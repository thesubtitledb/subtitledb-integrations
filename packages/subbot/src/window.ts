/**
 * A window of the sound: where it is cut, what a model is asked about it, and the lines that
 * come of the answer. The same on a page, for a viewer, and on a server, for a whole file.
 */
import { audioCtxFor } from './asr/models.js';
import type { AsrOptions } from './asr/protocol.js';
import { quietestAt } from './audio/pcm.js';
import { RATE } from './audio/resample.js';
import { type Cue, type Segment, segmentsToCues, type Tier, trimToSpeech } from './cues.js';
import { digits } from './numbers.js';
import { LEAST, phrase, SEAM, type Span } from './schedule.js';
import type { Done } from './workers.js';

/** What a model hears, where that starts in the film, and where somebody speaks in it. */
export interface Heard {
  pcm: Int16Array;
  at: number;
  spans: Span[];
}

/** What it covers of the film, and what is heard of that. Null when nobody speaks. */
export interface Stretch {
  t0: number;
  t1: number;
  heard: Heard | null;
  /** Whether it ends where the speaker does, and not in the middle of what is said. */
  paused?: boolean;
}

/**
 * The most characters written per second of speech: a decoder in a loop writes more. In
 * windows of real subtitles in fifteen languages the fastest one in a hundred has 9
 * (Japanese) to 28 (Malayalam). Not tokens: of those Malayalam takes seven times what
 * English does.
 */
const CHARS_PER_SEC = 35;
/**
 * A window of this many seconds, with this much speech, that came to nothing is heard again
 * in two halves: the model got lost in it, and in a shorter one it seldom does.
 */
const HALVE = { size: 4, speech: 2 };

/** How long it is, and how long somebody speaks in it, in seconds. */
export const lengthOf = ({ pcm }: Heard): number => pcm.length / RATE;
export const speechIn = ({ at, spans }: Heard): number =>
  spans.reduce((n, [a, b]) => n + b - Math.max(a, at), 0);

/**
 * The first window of a sound that starts at `t0` and was asked for up to `t1`, with `said`
 * where somebody speaks in it. It ends in a pause, or where it is quietest near the end, and
 * the next one starts there. `at`, `soon` and `last` are those of `phrase`, in film time. With
 * `whole` one without a pause goes on to the end of the sound.
 */
export function cutWindow(
  pcm: Int16Array,
  t0: number,
  t1: number,
  said: readonly Span[],
  {
    at: from = t0,
    whole = false,
    ...how
  }: { at?: number; soon?: number; last?: boolean; whole?: boolean } = {},
): Stretch {
  const len = pcm.length / RATE;
  const spans = said
    .filter(([a]) => a < t0 + len)
    .map(([a, b]): Span => [a, Math.min(b, t0 + len)]);
  const c = phrase(
    spans.map(([a, b]) => [a - t0, b - t0]),
    len,
    { at: from - t0, ...how },
  );
  if (!c) return { t0: from, t1, heard: null };
  const at = t0 + c.from;
  if (c.to === c.from) return { t0: from, t1: at, heard: null };
  // Nobody paused: the quietest point near the end.
  const quiet = () => quietestAt(pcm, Math.max(c.from + LEAST / 2, len - 1.5), len);
  const to = c.paused ? c.to : whole ? len : quiet();
  // What comes back may be a codec frame short of what was asked for.
  const end = to < len ? t0 + to : t1;
  const heard = {
    pcm: pcm.slice(Math.round(c.from * RATE), Math.round(to * RATE)),
    at,
    spans: spans.filter(([a, b]) => b > at && a < end).map(([a, b]): Span => [a, Math.min(b, end)]),
  };
  return { t0: Math.min(from, at), t1: end, heard, paused: c.paused };
}

/** `segments` without the word that is still being said where the sound ends, at `edge`. */
export function whole(segments: Segment[], { spans }: Heard, edge: number): Segment[] {
  const last = segments.at(-1);
  if (!last || (spans.at(-1)?.[1] ?? 0) < edge - 0.15) return segments;
  const text = last.text.trimEnd().replace(/\s+\S+$/, '');
  if (text === last.text.trimEnd()) return segments;
  const { tokens } = last;
  const from = tokens?.map((k) => /^\s/.test(k.text)).lastIndexOf(true) ?? -1;
  const kept = from > 0 ? tokens?.slice(0, from) : undefined;
  const t1 = kept?.at(-1)?.t1 ?? last.t1;
  const rest = { ...last, text, t1 };
  if (kept) rest.tokens = kept;
  else delete rest.tokens;
  return [...segments.slice(0, -1), rest];
}

/** What was said from `t` on, of `segments` with the time of each token. */
export function after(segments: Segment[], t: number): Segment[] {
  return segments.flatMap((s) => {
    if (s.t0 >= t) return [s];
    const from = s.tokens?.findIndex((k) => /^\s/.test(k.text) && k.t0 >= t - 0.05) ?? -1;
    const tokens = from < 0 ? [] : (s.tokens?.slice(from) ?? []);
    const text = tokens.map((k) => k.text).join('');
    return text.trim() ? [{ ...s, t0: tokens[0]?.t0 ?? t, text, tokens }] : [];
  });
}

/** What a model is asked about a window. */
export function optionsFor(heard: Heard, language: string, translate = false): AsrOptions {
  return {
    language,
    translate,
    audioCtx: audioCtxFor(lengthOf(heard)),
    tokenTimestamps: true,
    maxLen: 0,
    singleSegment: true,
    maxChars: Math.ceil(speechIn(heard) * CHARS_PER_SEC) + 40,
  };
}

/**
 * The lines of a window that ends at `t1`. The model may have broken off: what comes after
 * its last whole line, at `end`, is another window. `lost`: it had no such line.
 */
export function linesFrom(
  r: Done,
  { at, spans }: Heard,
  t1: number,
  tier: Tier,
): { cues: Cue[]; end: number; lost: boolean } {
  const lost = r.cut !== undefined && r.cut - at < SEAM;
  const end = r.cut === undefined || lost ? t1 : Math.min(r.cut, t1);
  const cues = trimToSpeech(segmentsToCues(r.segments, tier, at, end, spans), spans);
  if (r.lang === 'en') for (const c of cues) c.text = digits(c.text);
  return { cues, end, lost };
}

/** Whether there is enough in a window that came to nothing for two halves. */
export const divides = (heard: Heard): boolean =>
  lengthOf(heard) >= HALVE.size && speechIn(heard) >= HALVE.speech;

/** What there is of a window between two times. */
export function partOf<T extends Stretch>(window: T, t0: number, t1: number): T {
  const { heard } = window;
  if (!heard) return { ...window, t0, t1 };
  const at = Math.max(t0, heard.at);
  const end = Math.min(t1, heard.at + lengthOf(heard));
  const sample = (t: number) => Math.round((t - heard.at) * RATE);
  const spans = heard.spans
    .filter(([a, b]) => b > at && a < end)
    .map(([a, b]): Span => [Math.max(a, at), Math.min(b, end)]);
  return { ...window, t0, t1, heard: { pcm: heard.pcm.slice(sample(at), sample(end)), at, spans } };
}

/** A window in two, cut in the pause nearest its middle, or where it is quietest there. */
export function halves<T extends Stretch>(window: T): T[] {
  const { t0, t1, heard } = window;
  if (!heard) return [];
  const { at, pcm, spans } = heard;
  const len = lengthOf(heard);
  const off = (t: number) => Math.abs(t - at - len / 2);
  const pauses = spans
    .slice(1)
    .map(([b], i) => ((spans[i] as Span)[1] + b) / 2)
    .filter((t) => off(t) < len / 4)
    .sort((x, y) => off(x) - off(y));
  const cut = pauses[0] ?? at + quietestAt(pcm, 0.35 * len, 0.65 * len);
  return [partOf(window, t0, cut), partOf(window, cut, t1)];
}

/**
 * Windows in a row are written again in another language when all in all that is so many times
 * likelier than the one they were written in. One with less speech than this counts for less.
 * A language that the film is known to have takes less: two windows are in it, or those that
 * sound like it, each so sure by itself, are so many times likelier over the whole film.
 */
export const OTHER = { speech: 3, odds: 500, known: 20, film: 1e6 };

/** How many times likelier the language a window sounds like most makes it. */
export const oddsOf = (odds: number, speech: number): number =>
  speech < OTHER.speech ? odds ** (speech / OTHER.speech) : odds;

/** What films are mostly in, and the models know well. */
const COMMON = new Set(
  `ar bg ca cs da de el en es et fa fi fr gl he hi hr hu id it ja ko lt lv ms nl no pl pt ro ru sk
  sl sr sv ta te th tl tr uk ur vi zh`.split(/\s+/),
);
/** So many times less is one of the others believed: English in a hall is Welsh, or Javanese. */
const RARE = 50;
export const trust = (lang: string, odds: number): number =>
  COMMON.has(lang) ? odds : odds / RARE;

/**
 * With no language known yet, a window is English unless another is so many times likelier.
 * Of 74 windows that were in another language 71 were 13 times likelier or more.
 */
const FOREIGN = 10;

type Said = { lang: string; likely?: [string, number]; segments: unknown[] };

/**
 * `r`, or the same window written in English: what it is taken for from a few words is often
 * wrong. A language is `sure` once one window was clearly in it, and the next need not be. Where
 * that is English another takes as much as later in a film: a halting speaker in a hall was 130
 * times likelier to be Turkish, a sentence after clear English.
 */
export async function orEnglish<T extends Said>(
  r: T,
  speech: number,
  sure: Set<string>,
  again: () => Promise<T>,
): Promise<T> {
  if (r.lang === 'en') {
    if (speech >= OTHER.speech && r.segments.length) sure.add('en');
    return r;
  }
  const as = await again();
  return as.likely && believed(as.likely, sure) ? r : as;
}

/**
 * The same from the other end, for who writes in English first: `as` is that, and `other` writes
 * the window in the language it is in. Music sounds like Javanese or Latin, and a model that
 * writes it in those takes seconds for nothing.
 */
export async function englishFirst<T extends Said>(
  as: T,
  speech: number,
  sure: Set<string>,
  other: (lang: string) => Promise<T>,
): Promise<T> {
  if (as.likely) return believed(as.likely, sure) ? other(as.likely[0]) : as;
  if (speech >= OTHER.speech && as.segments.length) sure.add('en');
  return as;
}

function believed(likely: [string, number], sure: Set<string>): boolean {
  const [lang] = likely;
  const odds = trust(...likely);
  const english = sure.has('en');
  const clear = odds >= (english ? OTHER.odds : FOREIGN);
  if (clear) sure.add(lang);
  return clear || (sure.has(lang) && odds > (english ? OTHER.known : 1));
}

export const together = (odds: number[]): number => odds.reduce((n, x) => n * x, 1);
