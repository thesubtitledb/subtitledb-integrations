/** When to ask which film it is by what was heard, and when to believe the answer. */
import { agreement, type SpeechCue, sharedWords } from '@subtitledb/core';

/** Words heard before each corpus lookup; after the last miss the transcription stays. */
export const IDENTIFY_WORDS = [30, 60, 120];
/** Lines sent per lookup, and characters of each: the route's caps. */
const IDENTIFY_CUES = 80;
const IDENTIFY_CHARS = 500;
/**
 * A match is shown once the words heard from 30 s past the lookup's first line agree
 * with the file: a show's theme or intro matches another episode, its dialogue after
 * does not. Bench (2026-10-27, TehTranScriber transcripts against whole files): right
 * matches agreed on 50-100% of those trigrams, a wrong episode on 0-31%.
 */
export const VERIFY_AFTER_MS = 30_000;
/** Trigrams heard before deciding, and the most before giving up on a match. */
const VERIFY_MIN = 12;
const VERIFY_MAX = 30;
const VERIFY_SHARE = 0.35;
/** One word per character where a script has no spaces, as the corpus index counts them. */
const WORDS = /[\u0e00-\u0eff\u1000-\u109f\u1780-\u17ff\u3040-\u30ff\u3400-\u9fff]|[\p{L}\p{N}]+/gu;

type Said = ReadonlyArray<{ start: number; text: string }>;

export function wordCount(cues: ReadonlyArray<{ text: string }>): number {
  let n = 0;
  for (const c of cues) n += c.text.match(WORDS)?.length ?? 0;
  return n;
}

const speech = (cues: Said): SpeechCue[] =>
  cues.map((c) => ({ start_ms: Math.round(c.start * 1000), text: c.text }));

/** The first lines heard, as a lookup takes them. */
export const toAsk = (cues: Said): SpeechCue[] =>
  speech(cues.slice(0, IDENTIFY_CUES)).map((c) => ({
    ...c,
    text: c.text.slice(0, IDENTIFY_CHARS),
  }));

/** What was heard after the lines `asked` with, and past an opening that episodes share. */
function laterThan(asked: readonly SpeechCue[], cues: Said): SpeechCue[] {
  const from = (asked[0]?.start_ms ?? 0) + VERIFY_AFTER_MS;
  const after = asked.at(-1)?.start_ms ?? 0;
  return speech(cues).filter((c) => c.start_ms > after && c.start_ms >= from);
}

/** Whether a file goes on as what is heard after the lines `asked` with. Null: not known yet. */
export function goesOn(
  file: readonly SpeechCue[],
  asked: readonly SpeechCue[],
  cues: Said,
): boolean | null {
  const { hits, total } = agreement(file, laterThan(asked, cues));
  if (total >= VERIFY_MIN && hits >= total * VERIFY_SHARE) return true;
  return total >= VERIFY_MAX ? false : null;
}

/**
 * To name a video after a line or two: when to ask, and what to take. Bench (2026-12-29):
 * 4,323 transcripts with up to 30% of the words misheard, and 180 real recordings. Next to
 * 30, 60 and 120 words with 10 trigrams it named more (84% of films, not 69%, with 15%
 * misheard), as many wrong films, and the middle recording after 25 s instead of 44.
 */
export const EARLY = {
  /** Lookups for one video at most, and the new words between two. */
  tries: 8,
  words: 6,
  /** Matching word trigrams. With 3, twice as many episodes were wrong. */
  hits: 4,
  /** The API's confidence. An episode is looked at again later, a film is not. */
  film: 0.9,
  episode: 0.8,
  /** Of all the words heard, how many the file has to say at that moment. */
  share: 0.5,
} as const;

/** Whether the file of an early answer says most of what was heard. */
export const says = (file: readonly SpeechCue[], cues: Said): boolean =>
  sharedWords(file, speech(cues)) >= EARLY.share;

const LATER_HITS = 3;
const LATER_MAX = 60;
const LATER_MS = 15_000;

/**
 * Whether an episode that is on screen already is the right one: {@link goesOn} for a small
 * model, which hears too little right for a share. Only a file that goes on in other words is
 * false.
 */
export function staysRight(
  file: readonly SpeechCue[],
  asked: readonly SpeechCue[],
  cues: Said,
): boolean | null {
  const { hits, total } = agreement(file, laterThan(asked, cues), LATER_MS);
  if (hits >= LATER_HITS) return true;
  return total >= LATER_MAX ? false : null;
}
