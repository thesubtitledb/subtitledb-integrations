import { describe, expect, it } from 'vitest';
import type { Span } from '../src/align.js';
import { beside, LIMITS, put } from '../src/beside.js';
import { film, linesFor } from './film.js';

/** The same film in another language: cut into other lines, and not all of them. */
const right = (minutes: number) => linesFor(film(minutes).speech, 7).filter((_, i) => i % 5);
const by = (lines: readonly Span[], s: number): Span[] => lines.map(([a, b]) => [a + s, b + s]);
const oneIn = (n: number, lines: Span[]) => lines.filter((_, i) => i % n === 1 % n);

describe('two subtitle files', () => {
  it.each([
    ['a film', 90, 1, 1],
    ['a video of two minutes', 2, 1, 1],
    ['a film, of which one file has only the signs', 90, 30, 1],
    ['a film, of which only the signs are on time', 90, 1, 30],
  ])('are put in time by each other: %s', async (_, minutes, few, fewRight) => {
    const lines = oneIn(few, linesFor(film(minutes).speech));
    const p = await beside(by(lines, 13), oneIn(fewRight, right(minutes)));
    expect(p.sure).toBeGreaterThan(LIMITS.enough);
    expect(p.parts).toHaveLength(1);
    expect(Math.abs((p.parts[0]?.shift ?? 0) + 13)).toBeLessThan(0.2);
  });

  it.each([
    ['six breaks', [400, 900, 1700, 2600, 3500, 4700], []],
    ['a scene more, and a last line hours after the film', [1700, -2600], [[359_990, 359_995]]],
  ] as Array<[string, number[], Span[]]>)('of which one has %s', async (_, cuts, after) => {
    // 25 seconds more from there on, or less.
    const late = (t: number) =>
      cuts.reduce((s, at) => s + (t > Math.abs(at) ? 25 * Math.sign(at) : 0), 0);
    const lines = linesFor(film(90).speech).filter(
      ([a]) => !cuts.some((x) => a > -x && a < 25 - x),
    );
    const broken = lines.map(([a, b]): Span => [a + late(a), b + late(a)]);
    const p = await beside(broken, [...right(90), ...after]);
    const off = lines.filter(([a], i) => Math.abs((put(p, broken[i] as Span)?.[0] ?? 0) - a) > 0.3);
    expect(off.length).toBeLessThan(lines.length / 50);
  });

  it('of two films are not, and neither is one without lines', async () => {
    const other = linesFor(film(90, 9).speech);
    for (const [lines, on] of [
      [other, right(90)],
      [oneIn(30, other), right(90)],
      [other, oneIn(30, right(90))],
      [[], right(90)],
      [other, []],
      [[], []],
    ] as Array<[Span[], Span[]]>)
      expect((await beside(lines, on)).sure).toBeLessThan(LIMITS.enough);
  });
});
