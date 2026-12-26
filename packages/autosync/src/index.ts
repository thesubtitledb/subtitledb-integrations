/**
 * Auto sync: puts a subtitle file in time with the film on the page.
 *
 * `runSync` is the engine contract from `@subtitledb/core`, for a file a session loaded;
 * `syncFile` is the call for a file of the page's own. Both compare the file's lines with a
 * subtitle that is known to be on time, when there is one, and otherwise with where somebody
 * speaks in a few short stretches of the film's sound. The sound is read and listened to by
 * SubBot's workers, without its speech model. The player is never touched.
 */
import {
  type SubtitleFile,
  type SyncRequest,
  type SyncResult,
  syncFailed,
  syncResult,
  toVtt,
} from '@subtitledb/core';
import { type Placed, place, type Span } from './align.js';
import { type EarsDeps, withEars } from './ears.js';
import { linesOf, readFile, retime } from './file.js';
import { LIMITS, moved, type Sound, search } from './search.js';

export type { EarsDeps as RunDeps } from './ears.js';

/** A file no line of which is off by as much as this, in seconds, is on time. */
const LEAVE = 0.3;
/** A subtitle that is known to be on time costs nothing to look at: more of it, and longer. */
const WRITTEN = { ...LIMITS, length: 30, first: 12, most: 30 };

export async function runSync(req: SyncRequest, deps: EarsDeps): Promise<SyncResult> {
  try {
    return await withEars(req, deps, async (ears) => {
      const { film } = ears;
      const lines = linesOf(req);
      const { reference } = req.config;
      const right = reference ? linesOf(await readFile(reference)) : film.right;
      if (right) {
        const found = await search(lines, asSound(right), undefined, WRITTEN);
        if (reference || isSure(found)) return answer(req, found, { by: 'reference' });
      }
      let seconds = 0;
      const sound: Sound = {
        known: film.heard,
        duration: ears.duration,
        hear: async (from, to) => {
          req.signal?.throwIfAborted();
          const heard = await ears.hear(from, to);
          seconds += heard.to - heard.from;
          return heard;
        },
      };
      const found = await search(lines, sound, (p) => {
        const now = answer(req, p, {});
        if (now.status === 'moved') req.early?.(now.text);
      });
      // For the next file: lines in time say more than the speech they were put in time by.
      if (isSure(found)) film.right = moved(lines, found);
      return answer(req, found, { by: 'speech', heard: Math.round(seconds) });
    });
  } catch (e) {
    req.signal?.throwIfAborted();
    return syncFailed(req, e);
  }
}

const isSure = (p: Placed) => p.sure >= LIMITS.enough && p.strange < LIMITS.sure;

/** A subtitle that is on time, as if its lines were what is said in the film. */
const asSound = (lines: readonly Span[]): Sound => ({
  duration: async () => lines[lines.length - 1]?.[1] ?? 0,
  hear: async (from, to) => {
    // The page gets a turn between two stretches.
    await new Promise((r) => setTimeout(r));
    const speech = lines.flatMap(([a, b]): Span[] =>
      b > from && a < to ? [[Math.max(a, from), Math.min(b, to)]] : [],
    );
    return { from, to, speech };
  },
});

const ms = (seconds: number) => Math.round(seconds * 1000);

/** The result for a file that belongs at `p`, with its lines moved there. */
export function answer(
  req: Pick<SyncRequest, 'text' | 'format'>,
  p: Placed,
  how: Partial<SyncResult>,
  { sure, enough } = LIMITS,
): SyncResult {
  if (p.strange >= sure) return syncResult('other-film', req, { ...how, confidence: p.strange });
  const known = { ...how, confidence: p.sure };
  if (p.sure < enough) return syncResult('unsure', req, known);
  let off = 0;
  let removed = 0;
  const text = retime(req, (start, end) => {
    const at = place(p, start / 1000);
    off = Math.max(off, at === null ? LEAVE : Math.abs(at - start / 1000));
    const over = (at ?? 0) * 1000 + p.rate * (end - start);
    // In a scene that this film does not have, or over before the film starts.
    if (at !== null && over > 0) return [at * 1000, over];
    removed++;
    return null;
  });
  if (off < LEAVE) return syncResult('on-time', req, known);
  return syncResult(
    'moved',
    { text, format: req.format },
    {
      ...known,
      offsetMs: ms(p.parts[0]?.shift ?? 0),
      rate: p.rate,
      ...(p.parts.length > 1 && {
        parts: p.parts.map((x) => ({ fromMs: ms(x.from), offsetMs: ms(x.shift) })),
      }),
      ...(removed && { removed }),
    },
  );
}

/** With its text as a `<track>` takes it. One that cannot be converted stays as it came. */
function asVtt(r: SyncResult): SyncResult {
  try {
    return { ...r, text: toVtt(r.text, r.format), format: 'vtt' };
  } catch {
    return r;
  }
}

/**
 * For a file of the page's own. Answers with WebVTT, and gives it to the `<track>` when the
 * file came as one.
 */
export async function syncFile(
  { file, ...req }: Omit<SyncRequest, 'text' | 'format'> & { file: SubtitleFile },
  deps: EarsDeps,
): Promise<SyncResult> {
  const track = file && typeof file === 'object' && 'track' in file ? file : null;
  let src = track?.src;
  const reading = readFile(file);
  try {
    return await withEars(req, deps, async (ears) => {
      // The engine loads while the file does.
      if (!req.config.reference) ears.start();
      const read = await reading;
      let shown = read.text;
      const put = (text: string) => {
        // Unless the page has given the track another file since.
        if (!track || track.src !== src || text === shown) return;
        shown = text;
        const vtt = new Blob([toVtt(text, read.format)], { type: 'text/vtt;charset=utf-8' });
        // Not revoked: the page may load its track again.
        src = URL.createObjectURL(vtt);
        track.src = src;
      };
      const r = await runSync({ ...req, ...read, early: put }, deps);
      put(r.text);
      return asVtt(r);
    });
  } catch (e) {
    return asVtt(syncFailed(await reading.catch(() => ({ text: '', format: '' })), e));
  }
}
