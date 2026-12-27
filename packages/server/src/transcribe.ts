/** AI transcription: a subtitle file written from what is said in a film. */
import {
  type Cue,
  cuesToVtt,
  formatTimestamp,
  held,
  OTHER,
  oddsOf,
  together,
} from '@subtitledb/subbot/server';
import { type Deps, HERE } from './engine.js';
import { spoken, Writer, type Written } from './lines.js';
import type { Transcribed, TranscribeOptions } from './types.js';

/** How many times likelier `lang` is than what a window is written in. */
const odds = (w: Written, lang: string): number =>
  w.likely?.[0] === lang ? oddsOf(w.likely[1], spoken(w)) : 1;

/**
 * Writes what is in the wrong language again: a film may change its own, and its first windows
 * were written before that was known.
 */
async function rightLanguage(parts: Written[], writer: Writer): Promise<void> {
  const again = (list: Written[], lang: string) =>
    Promise.all(
      list.map(async (w) => {
        parts[parts.indexOf(w)] = await writer.write(w.window, lang);
      }),
    );
  const { language } = writer;
  if (language === 'auto') return;
  const early = parts.filter((w) => w.told === 'auto' && w.lang !== language);
  await again(early, language);
  for (const lang of new Set(parts.flatMap((w) => w.likely?.[0] ?? []))) {
    const sure = parts.map((w) => odds(w, lang)).filter((x) => x >= OTHER.known);
    const enough = together(sure) >= OTHER.film ? OTHER.known : OTHER.odds;
    const runs: Written[][] = [[]];
    for (const w of parts) {
      if (odds(w, lang) > 1) runs.at(-1)?.push(w);
      // A word or two in between do not end it.
      else if (spoken(w) >= OTHER.speech) runs.push([]);
    }
    for (const run of runs)
      if (together(run.map((w) => odds(w, lang))) >= enough) await again(run, lang);
  }
}

/** The most characters of a line on screen: longer ones are broken in two. */
const WIDE = 42;

function broken(text: string): string {
  if (text.length <= WIDE) return text;
  // At the space nearest the middle, and after a comma or a full stop rather than another one.
  let best = -1;
  let least = Number.POSITIVE_INFINITY;
  for (let i = text.indexOf(' '); i > 0; i = text.indexOf(' ', i + 1)) {
    const off = Math.abs(i - text.length / 2) - (/[,.!?;:]/.test(text[i - 1] as string) ? 8 : 0);
    if (off < least) [best, least] = [i, off];
  }
  return best < 0 ? text : `${text.slice(0, best)}\n${text.slice(best + 1)}`;
}

function toSrt(cues: Cue[]): string {
  const at = (s: number) => formatTimestamp(s).replace('.', ',');
  return cues.map((c, i) => `${i + 1}\n${at(c.start)} --> ${at(c.end)}\n${c.text}\n`).join('\n');
}

export async function transcribe(
  media: string,
  options: TranscribeOptions = {},
  deps: Deps = HERE,
): Promise<Transcribed> {
  const { signal, format = 'srt', onProgress } = options;
  try {
    return await Writer.run(media, options, deps, async (writer) => {
      const free = writer.language === 'auto';
      const { duration } = writer.film;
      const parts: Written[] = [];
      let said = 0;
      let lost = 0;
      for await (const w of writer.windows()) {
        said += spoken(w);
        if (w.lost) lost += spoken(w);
        // The sound is kept of those alone that may have to be written again.
        if (!free || (w.told !== 'auto' && !w.likely)) w.window.heard.pcm = new Int16Array(0);
        parts.push(w);
        onProgress?.(Math.min(w.window.t1, duration), duration);
      }
      onProgress?.(duration, duration);
      if (options.model === 'parakeet' && lost > said / 2)
        throw new Error('parakeet writes English alone, and most of this is something else');
      if (free) await rightLanguage(parts, writer);
      const cues = held(parts.flatMap((w) => w.cues)).map((c) => ({ ...c, text: broken(c.text) }));
      return {
        status: cues.length ? 'done' : 'silent',
        text: cues.length ? (format === 'vtt' ? cuesToVtt(cues) : toSrt(cues)) : '',
        format,
        lang: writer.lang,
      };
    });
  } catch (e) {
    signal?.throwIfAborted();
    const error = e instanceof Error ? e : new Error(String(e));
    return { status: 'failed', text: '', format, lang: null, error };
  }
}
