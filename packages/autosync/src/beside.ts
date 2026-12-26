/**
 * Puts a subtitle file in time by another one that is on time: the same film's in another
 * language, or a file that was moved before. It needs no sound and nothing of SubBot, so the
 * browser extension takes this part alone.
 */
import type { Placed, Span } from './align.js';
import { LIMITS, search } from './search.js';

export { spoken } from './file.js';
export { LIMITS, put } from './search.js';

/** Lines cost nothing to look at, so there are more stretches than of the sound. */
const WRITTEN = { ...LIMITS, first: 8, most: 40 };
/** And they are longer: 30 s, and up to a minute for four lines of a file that has few. */
const LENGTH = 30;
const LONGEST = 60;
const LINES = 4;
/** Stretches that a short video still has, for enough of them to agree. */
const PARTS = 6;

/** Where `lines` belong, `right` being the lines that are on time. */
export function beside(lines: readonly Span[], right: readonly Span[]): Promise<Placed> {
  const end = right[right.length - 1]?.[1] ?? 0;
  const sound = {
    duration: async () => end,
    // Lines that are on time, as if they were what is said in the film.
    hear: async (from: number, to: number) => {
      // The page gets a turn between two stretches.
      await new Promise((r) => setTimeout(r));
      const speech = right.flatMap(([a, b]): Span[] =>
        b > from && a < to ? [[Math.max(a, from), Math.min(b, to)]] : [],
      );
      return { from, to, speech };
    },
  };
  const wide = Math.max(LENGTH, (LINES * end) / (lines.length || 1));
  const length = Math.max(5, Math.floor(Math.min(wide, LONGEST, end / PARTS)));
  return search(lines, sound, undefined, { ...WRITTEN, length });
}
