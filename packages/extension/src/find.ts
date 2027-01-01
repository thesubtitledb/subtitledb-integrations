/**
 * Names a film by its first lines: SubBot's small model writes down what is said, and
 * SubtitleDB tells which of its files begins like that. The corpus is indexed by how films
 * begin, so it has to be the opening that is heard.
 *
 * It asks after a line or two, and again with more until the answer is sure enough. The
 * subtitle of an episode is put on at once and taken off again when it goes on in other words:
 * a show's episodes may open alike.
 */
import { type CueTitle, createClient, type IdentifiedText, type SpeechCue } from '@subtitledb/core';
import { identifySpeech } from '@subtitledb/core/speech';
import type { AsrWorker } from '@subtitledb/subbot';
import {
  type Cue,
  cutWindow,
  EARLY,
  englishFirst,
  LIVE,
  linesFrom,
  optionsFor,
  RATE,
  says,
  speechIn,
  staysRight,
  toAsk,
  wordCount,
} from '@subtitledb/subbot/server';
import { Ahead, EVERY, PART, place, STRETCH } from './ahead.js';
import { CLIENT } from './api.js';
import { lastSaid, type Written } from './shared.js';
import type { Sound } from './sound.js';

/** The most of a film that is listened to, in seconds. */
export const OPENING = 600;
/** The first of what is said is written down in short parts, for so many seconds. */
const FIRST = 15;
/** All of so much is listened to before some of an opening without words is left out. */
const MUSIC = 90;
/** Lines the model is less sure of are not asked with: of music it writes some too. */
const SURE = 0.3;

export interface Progress extends Written {
  heard: number;
  asked: number;
  tries: number;
  doing: 'hear' | 'ask';
}

export interface FindOptions {
  /** Corpus code of what is spoken, or '' to hear it. */
  spoken: string;
  /** The viewer's languages, best first. */
  languages: string[];
  signal: AbortSignal;
  onProgress(p: Progress): void;
  /** All that was written down so far, for whoever goes on with it. */
  onHeard(cues: readonly Cue[], language: string): void;
  /** What the page says it is: an answer that says the same need not be as sure. */
  page?: { imdb: string; season: number; episode: number } | null;
  /** Puts the subtitle on. For an episode it goes on being checked after. */
  onFound(got: IdentifiedText, checking: boolean): Promise<void>;
  /** Of which show it is an episode, before it is known which one. */
  onShow?(show: CueTitle): void;
  /** Which titles it can be, as they fit alike. */
  onClose?(titles: CueTitle[]): void;
  /** It was another episode: takes it off. */
  onWrong(): void;
}

export type Ears = Pick<
  AsrWorker,
  'listen' | 'transcribe' | 'ears' | 'early' | 'ready' | 'up' | 'hear'
>;

/** Whether it was named. */
export async function findBySound(
  sound: Sound,
  asr: Ears,
  {
    spoken,
    languages,
    signal,
    page,
    onProgress,
    onHeard,
    onFound,
    onShow,
    onClose,
    onWrong,
  }: FindOptions,
): Promise<boolean> {
  const client = createClient({ client: CLIENT });
  const cues: Cue[] = [];
  const tongues = new Map<string, number>();
  const clear = new Set<string>();
  const wrong = new Set<string>();
  let lang = spoken;
  let questions = 0;
  let askedWith = 0;
  let failed: unknown = null;
  let shown: { got: IdentifiedText; asked: SpeechCue[] } | null = null;
  let to = 0;

  const language = () => lang || [...tongues].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  const tell = (doing: Progress['doing']) =>
    onProgress({
      heard: to,
      words: wordCount(cues),
      said: lastSaid(cues),
      language: language(),
      asked: questions,
      tries: EARLY.tries,
      doing,
    });

  const same = (imdb: string, season = 0, episode = 0) =>
    page?.imdb === imdb && page.season === season && page.episode === episode;
  const deps = {
    client,
    languages,
    signal,
    budget: () => true,
    early: {
      hits: EARLY.hits,
      show: (t: CueTitle) => void (signal.aborted || onShow?.(t)),
      close: (all: CueTitle[]) => void (signal.aborted || onClose?.(all)),
      sure: (t: CueTitle, confidence: number) =>
        same(t.imdb, t.season, t.episode) || confidence >= (t.episode ? EARLY.episode : EARLY.film),
    },
  };

  /** Asks when there is something new to ask with. True once nothing is left to do. */
  const known = async (): Promise<boolean> => {
    if (shown) {
      const right = staysRight(shown.got.reference ?? [], shown.asked, cues);
      if (right !== false) return right === true;
      wrong.add(keyOf(shown.got));
      shown = null;
      onWrong();
      signal.throwIfAborted();
      tell('hear');
    }
    const said = language();
    const words = wordCount(cues);
    if (!said || questions >= EARLY.tries || words < askedWith + EARLY.words) return false;
    questions++;
    askedWith = words;
    tell('ask');
    const asked = toAsk(cues);
    let got: IdentifiedText | null = null;
    try {
      got = await identifySpeech(deps, said, asked);
      failed = null;
    } catch (err) {
      // It asks again with more words, unless this was the last time.
      signal.throwIfAborted();
      failed = err;
    }
    if (!got || wrong.has(keyOf(got)) || !says(got.reference ?? [], cues)) {
      tell('hear');
      return false;
    }
    const { imdb_id: imdb, season, episode, show } = got.identified;
    const checking = Boolean(season || episode || show) && !same(imdb, season, episode);
    await onFound(got, checking);
    if (!checking) return true;
    shown = { got, asked };
    return false;
  };

  /** A lookup is out while the next words are written down. */
  let asking: Promise<void> | null = null;
  let done = false;
  let broke: { err: unknown } | null = null;
  const look = () => {
    asking ??= (async () => {
      let had: number;
      do {
        had = cues.length;
        done = await known();
        // More was said in the meantime.
      } while (!done && cues.length > had);
    })()
      .catch((err) => {
        broke = { err };
      })
      .finally(() => {
        asking = null;
      });
    return asking;
  };

  const film = new Ahead(sound);
  /** Something was heard that is no words: music, say. */
  let wordless = false;
  let began = false;
  const early = (at: number) => at < (cues[0]?.start ?? at) + FIRST;
  /**
   * The next part, fetched while the one before is written down. Short ones until enough was
   * said to name most films, then longer ones: those are heard better. It is fetched far ahead,
   * but for a player's own sound: that is only there as far as it has loaded.
   */
  const read = (at: number, silent: boolean, skim: boolean) => {
    const size = early(at) ? PART : LIVE.size;
    const has = sound.has?.();
    // A long part is not waited for while the player loads.
    if (has) return film.read(at, has.some(([a, b]) => a <= at && b >= at + size) ? size : PART);
    if (skim) {
      film.skim(at, MUSIC, OPENING);
      return film.read(at, at < MUSIC - 1 ? STRETCH : PART, 1);
    }
    film.fetch(at, OPENING);
    if (cues.length || !silent) return film.read(at, size, PART);
    return film.read(at, STRETCH, 1);
  };

  // What a player was given is there at once, and may not go so far yet. What is further on is
  // asked for when the first part is in, so that it does not hold that up on a slow line.
  if (!sound.has?.()) film.fetch(0, FIRST);
  let next = film.read(0, PART);
  for (let at = 0; at < OPENING; ) {
    let heard = await next;
    signal.throwIfAborted();
    // The next part that is there may be far into the film.
    if (!heard || heard.at >= OPENING) break;
    let end = heard.at + heard.pcm.length / RATE;
    // An opening without words is over before the model is in.
    await asr.ears;
    const spans = await asr.listen(heard.pcm, heard.at);
    // The first words are written down in short parts, however much was read.
    const words = (spans[0]?.[0] ?? end) + PART;
    if (early(heard.at) && words < end) {
      const pcm = heard.pcm.slice(0, Math.round((words - heard.at) * RATE));
      heard = { at: heard.at, pcm, last: false };
      end = words;
    }
    const w = cutWindow(heard.pcm, heard.at, end, spans, { last: heard.last });
    // Never the same stretch twice.
    const on = Math.max(w.t1, heard.at + 1);
    const silent = !cues.length && (!w.heard || wordless);
    // Films open with minutes of music. All of that is not loaded to find the first words in it.
    // Where a voice is heard that is not understood yet, nothing is left out.
    const skips = !spans.length && !began && !sound.has?.() && on >= FIRST;
    const goOn = (from: number, skim: boolean) => {
      at = skim && from >= MUSIC - 1 && from > end - 0.5 ? place(from, MUSIC) : from;
      next = !heard || heard.last || at >= OPENING ? Promise.resolve(null) : read(at, silent, skim);
      next.catch(() => {});
    };
    goOn(on, skips);
    if (w.heard) {
      to = w.heard.at;
      tell('hear');
      const how = optionsFor(w.heard, lang || 'en');
      if (!asr.up) {
        // The half of the model that listens comes first, and English is written before the last
        // words are in.
        asr.hear(w.heard.pcm, w.heard.at, how.audioCtx);
        await (!lang || lang === 'en' ? asr.early : asr.ready);
      }
      const { pcm, at: from } = w.heard;
      const write = (language: string) => asr.transcribe(pcm, from, w.t1, { ...how, language });
      const first = await write(how.language);
      const r = lang ? first : await englishFirst(first, speechIn(w.heard), clear, write);
      signal.throwIfAborted();
      if (done) return true;
      const segments = r.segments.filter((x) => x.p >= SURE);
      const lines = linesFrom({ ...r, segments }, w.heard, w.t1, 'live').cues;
      if (lines.length && !began) {
        began = true;
        // They began in what was left out before it.
        const left = heard.at - (EVERY - PART);
        if (skips && left >= MUSIC) {
          goOn(left, false);
          continue;
        }
        if (skips) goOn(on, false);
      }
      cues.push(...lines);
      wordless = !cues.length;
      if (!lang && lines.length) {
        const n = (tongues.get(r.lang) ?? 0) + 1;
        tongues.set(r.lang, n);
        if (n > 1) lang = r.lang;
      }
      if (lines.length) onHeard(cues, language() ?? '');
    }
    to = at;
    tell('hear');
    const asked = look();
    if (shown || heard.last || questions >= EARLY.tries) await asked;
    signal.throwIfAborted();
    if (broke) break;
    if (done) return true;
    if (heard.last || (!shown && questions >= EARLY.tries)) break;
  }
  if (asking) await asking;
  signal.throwIfAborted();
  if (broke) throw (broke as { err: unknown }).err;
  if (done) return true;
  // Nothing spoke against it as far as could be heard.
  if (shown) return true;
  if (failed) throw failed;
  return false;
}

const keyOf = ({ identified: i }: IdentifiedText) => `${i.imdb_id}:${i.season}:${i.episode}`;
