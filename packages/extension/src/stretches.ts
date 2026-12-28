/** Which parts of a film to play for auto sync, where its sound cannot be read ahead. */

/** Seconds of each. */
export const STRETCH = 60;
const MOST = 4;
/** How far past the viewer it goes, as the player may not have more yet. */
const AHEAD = 180;
/** How far before its first line one begins: the lines may be late. */
const BEFORE = 8;

/**
 * Where they start, the one with the most lines first: among what was watched and a little
 * more, or from the first line on when that is further.
 */
export function stretches(
  lines: ReadonlyArray<readonly [number, number]>,
  watched: number,
  duration: number,
): number[] {
  const first = lines[0]?.[0] ?? 0;
  const end = Math.min(duration, Math.max(watched, first) + AHEAD);
  const last = Math.max(0, end - STRETCH);
  const all = lines
    .map(([start]) => Math.max(0, Math.min(start - BEFORE, last)))
    .filter((_, i) => (lines[i] as readonly [number, number])[0] < end)
    .map((at) => ({ at, n: lines.filter(([s]) => s >= at && s < at + STRETCH).length }))
    .sort((a, b) => b.n - a.n || a.at - b.at);
  const out: number[] = [];
  for (const { at } of all)
    if (out.length < MOST && out.every((o) => Math.abs(o - at) >= STRETCH)) out.push(at);
  return out;
}
