/** When to ask which film it is by what was heard, and when to believe the answer. */
import { agreement, type SpeechCue } from '@subtitledb/core';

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

/** Whether a file goes on as what is heard after the lines `asked` with. Null: not known yet. */
export function goesOn(
  file: readonly SpeechCue[],
  asked: readonly SpeechCue[],
  cues: Said,
): boolean | null {
  const from = (asked[0]?.start_ms ?? 0) + VERIFY_AFTER_MS;
  const after = asked.at(-1)?.start_ms ?? 0;
  const later = speech(cues).filter((c) => c.start_ms > after && c.start_ms >= from);
  const { hits, total } = agreement(file, later);
  if (total >= VERIFY_MIN && hits >= total * VERIFY_SHARE) return true;
  return total >= VERIFY_MAX ? false : null;
}
