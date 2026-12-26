/**
 * Puts a subtitle file in time by another one that is on time: the same film's in another
 * language, or a file that was moved before. It needs no sound and nothing of SubBot, so the
 * browser extension takes this part alone.
 */
import { Aligner, type Heard, type Placed, type Span } from './align.js';
import { LIMITS } from './search.js';

export { spoken } from './file.js';
export { put } from './search.js';
export { LIMITS };

/** Seconds of a piece: 30, or the room that four lines take in a file with few, up to these. */
const LENGTH = 30;
const LONGEST = 240;
const LINES = 4;
/** Pieces that a short video still has, for enough of them to agree. */
const PARTS = 6;
/**
 * Pieces from one end to the other: the first ones tell the speed. Then so many before it can be
 * another film, which one with many cuts looks like at first, and before no part is overlooked.
 */
const FIRST = 5;
const OTHER = 17;
const LEAST = 65;
/** As sure that no shift is right, and it is another film. */
const STRANGE = 0.999;
/** The page gets a turn after so much work, in milliseconds. */
const TURN = 30;

/** The lines that are on time as if they were what is said in the film, in pieces. */
function piecesOf(right: readonly Span[], length: number): Heard[] {
  const pieces = new Map<number, Heard>();
  for (const [a, b] of right)
    for (let from = Math.floor(a / length) * length; from < b; from += length) {
      const to = from + length;
      const piece = pieces.get(from) ?? { from, to, speech: [] };
      pieces.set(from, piece);
      piece.speech.push([Math.max(a, from), Math.min(b, to)]);
    }
  return [...pieces.values()];
}

/** Where `lines` belong, `right` being the lines that are on time. */
export async function beside(lines: readonly Span[], right: readonly Span[]): Promise<Placed> {
  // A file with few of the lines is looked for in the whole one, whichever of them is on time.
  if (lines.length > 2 * right.length) {
    const p = await beside(right, lines);
    const parts = p.parts.map(({ from, shift }, k) => ({
      from: k && (from - shift) / p.rate,
      shift: -shift / p.rate,
    }));
    return { ...p, rate: 1 / p.rate, parts, open: [] };
  }
  const gaps = lines.slice(1).map(([at], k) => at - (lines[k] as Span)[0]);
  const gap = gaps.sort((a, b) => a - b)[gaps.length >> 1] ?? 0;
  const wide = Math.max(LENGTH, Math.min(LONGEST, LINES * gap));
  const end = right[right.length - 1]?.[1] ?? 0;
  const all = piecesOf(right, Math.max(5, Math.min(wide, end / PARTS)));
  const last = all.length - 1;
  const aligner = new Aligner(lines, true);
  const had = new Set<number>();
  for (let k = 0; k < FIRST && last >= 0; k++) had.add(Math.round((k * last) / (FIRST - 1)));
  let next = [...had];
  let since = performance.now();
  for (;;) {
    for (const i of next) {
      if (performance.now() - since > TURN) {
        await new Promise((r) => setTimeout(r));
        since = performance.now();
      }
      had.add(i);
      aligner.add(all[i] as Heard);
    }
    const found = aligner.place();
    const { sure, strange, parts } = found;
    if (had.size >= OTHER && strange >= STRANGE) return found;
    // Half way between two pieces: everywhere until it is sure, then at a cut.
    const known = sure >= LIMITS.sure && had.size >= LEAST;
    const look: Span[] = known ? [] : [[0, end]];
    for (const { from } of parts.slice(1)) look.push([from, from]);
    const sorted = [...had].sort((a, b) => a - b);
    next = sorted.slice(1).flatMap((j, k) => {
      const i = sorted[k] as number;
      const [from, to] = [all[i]?.from ?? 0, all[j]?.to ?? 0];
      return j - i > 1 && look.some(([a, b]) => a < to && b > from) ? [(i + j) >> 1] : [];
    });
    if (!next.length) return found;
  }
}
