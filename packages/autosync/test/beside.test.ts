import { describe, expect, it } from 'vitest';
import type { Span } from '../src/align.js';
import { beside, LIMITS } from '../src/beside.js';
import { film, linesFor } from './film.js';

/** The same film in another language: cut into other lines, and not all of them. */
const right = (minutes: number) => linesFor(film(minutes).speech, 7).filter((_, i) => i % 5);
const by = (lines: readonly Span[], s: number): Span[] => lines.map(([a, b]) => [a + s, b + s]);

describe('two subtitle files', () => {
  it.each([
    ['a film', 90, 1],
    ['a video of two minutes', 2, 1],
    ['a film, of which one file has only the signs', 90, 30],
  ])('are put in time by each other: %s', async (_, minutes, every) => {
    const lines = linesFor(film(minutes).speech).filter((_, i) => every === 1 || i % every === 1);
    const p = await beside(by(lines, 13), right(minutes));
    expect(p.sure).toBeGreaterThan(LIMITS.enough);
    expect(p.parts).toHaveLength(1);
    expect(Math.abs((p.parts[0]?.shift ?? 0) + 13)).toBeLessThan(0.2);
  });

  it('of two films are not, and neither is one without lines', async () => {
    const other = linesFor(film(90, 9).speech);
    for (const [lines, on] of [
      [other, right(90)],
      [other.filter((_, i) => i % 30 === 1), right(90)],
      [[], right(90)],
      [other, []],
      [[], []],
    ] as Array<[Span[], Span[]]>)
      expect((await beside(lines, on)).sure).toBeLessThan(LIMITS.enough);
  });
});
