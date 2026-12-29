/** Which part of a film to hear next for auto sync, where only what the player was given is there. */
import type { Spans } from './sound.js';

/** How far before its first line one begins. */
const BEFORE = 1;
/** Less than this tells nothing. */
const LEAST = 4;
/** What is further from any line is left out: a silence there says little. */
const FAR = 30;

/**
 * The `length` seconds with the most lines that are there and not heard yet. After those what is
 * left between them, as a silence tells something too. Null when there is no more for now.
 */
export function stretch(
  lines: Spans,
  there: Spans,
  heard: Spans,
  length: number,
): [number, number] | null {
  let best: { at: number; n: number } | null = null;
  for (const [a, b] of there) {
    if (b - a < length) continue;
    for (const [line] of lines) {
      if (line < a || line >= b) continue;
      const at = Math.min(Math.max(a, line - BEFORE), b - length);
      if (heard.some(([x, y]) => x < at + length - BEFORE && y > at + BEFORE)) continue;
      const n = lines.filter(([s]) => s >= at && s < at + length).length;
      if (!best || n > best.n) best = { at, n };
    }
  }
  if (best) return [best.at, best.at + length];
  for (const [a, b] of there) {
    let from = a;
    for (const [x, y] of [...heard, [b, b] as const].sort((p, q) => p[0] - q[0])) {
      const to = Math.min(x, b, from + length);
      // More comes at the end of a part: it is not cut up there, before its lines are in.
      if (x === b && to - from < length) break;
      if (to - from >= LEAST && lines.some(([s, e]) => s < to + FAR && e > from - FAR))
        return [from, to];
      from = Math.max(from, y);
    }
  }
  return null;
}
