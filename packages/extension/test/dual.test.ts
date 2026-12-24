import type { Cue } from '@subtitledb/core';
import { describe, expect, it } from 'vitest';
import { align, MATCHED, together } from '../src/align.js';
import { repeatFrom, stacked } from '../src/cues.js';
import { DEFAULT_DUAL, DEFAULT_STYLE, readDual, secondColor } from '../src/shared.js';

const cue = (start: number, end: number, text = `${start}`): Cue => ({ start, end, text });

/** A film's worth of lines at uneven times, the same for the same seed. */
function film(n: number, seed: number): Cue[] {
  let x = seed;
  const rnd = () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
  let at = 20_000;
  return Array.from({ length: n }, () => {
    at += 1200 + rnd() ** 2 * 9000;
    return cue(Math.round(at), Math.round(at + 900 + rnd() * 1500));
  });
}

const moved = (cues: Cue[], f: (t: number, i: number) => number) =>
  cues.map((c, i) => ({ ...c, start: Math.round(f(c.start, i)), end: Math.round(f(c.end, i)) }));
const worst = (a: Cue[], b: Cue[]) =>
  Math.max(...a.map((c, i) => Math.abs(c.start - (b[i] as Cue).start)));

describe('align', () => {
  const first = film(900, 7);

  it('takes out a shift', () => {
    const got = align(
      first,
      moved(first, (t) => t + 42_300),
    );
    expect(got.score).toBeGreaterThan(0.9);
    expect(worst(first, got.cues)).toBeLessThan(120);
  });

  it('takes out a PAL speed-up, minutes apart by the end', () => {
    const pal = moved(first, (t) => (t * 23.976) / 25 - 3000);
    expect(worst(first, pal)).toBeGreaterThan(120_000);
    const got = align(first, pal);
    expect(got.score).toBeGreaterThan(0.9);
    expect(worst(first, got.cues)).toBeLessThan(400);
  });

  it('follows a cut part way through', () => {
    const got = align(
      first,
      moved(first, (t, i) => (i < 430 ? t + 2000 : t - 25_000)),
    );
    const off = got.cues.filter((c, i) => Math.abs(c.start - (first[i] as Cue).start) > 350);
    expect(got.score).toBeGreaterThan(0.9);
    expect(off.length).toBeLessThan(10);
  });

  it('leaves another film’s file as it was, and says it does not fit', () => {
    const other = film(900, 99);
    const got = align(first, other);
    expect(got.score).toBeLessThan(MATCHED);
    expect(got.cues).toEqual(other);
  });

  it('does not take luck for a match in a file of a few lines', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const few = film(1000, seed + 100)
        .filter((_, i) => i % 40 === 0)
        .slice(0, 5 + (seed % 20));
      const got = align(first, few);
      expect(got.score, `seed ${seed}`).toBe(0);
      expect(got.cues).toEqual(few);
    }
  });

  it('keeps both of two cuts close together', () => {
    const got = align(
      first,
      moved(first, (t, i) => (i < 316 ? t : i < 390 ? t - 20_000 : t - 45_000)),
    );
    const off = got.cues.filter((c, i) => Math.abs(c.start - (first[i] as Cue).start) > 350);
    expect(off.length).toBeLessThan(12);
  });

  it('copes with empty files', () => {
    expect(align([], first)).toEqual({ cues: first, score: 0 });
    expect(align(first, [])).toEqual({ cues: [], score: 0 });
  });
});

describe('together', () => {
  it('makes edges that nearly meet meet, and leaves the rest', () => {
    const first = [cue(1000, 3000), cue(5000, 7000)];
    expect(together(first, [cue(1300, 2700), cue(5900, 8000)])).toEqual([
      { start: 1000, end: 3000, text: '1300' },
      { start: 5900, end: 8000, text: '5900' },
    ]);
  });
});

describe('together, where one line in the first is two in the second', () => {
  it('keeps the two one after the other', () => {
    const one = together([cue(1000, 3000), cue(6000, 8000)], [cue(1000, 2600), cue(2650, 5000)]);
    expect(one.map((c) => [c.start, c.end])).toEqual([
      [1000, 2650],
      [2650, 5000],
    ]);
    const two = together([cue(1400, 3000)], [cue(1000, 1800), cue(1850, 3000)]);
    expect(two.map((c) => [c.start, c.end])).toEqual([
      [1400, 1800],
      [1800, 3000],
    ]);
  });
});

describe('stacked', () => {
  it('draws nothing for lines that were emptied', () => {
    expect(stacked([cue(0, 1000, '')], [cue(0, 1000, '')])).toEqual([]);
    expect(stacked([cue(0, 1000, '')], [cue(0, 1000, 'b')])[0]?.text).toBe('b');
  });

  it('keeps the first subtitle over the second whichever starts first', () => {
    expect(stacked([cue(1000, 3000, 'a')], [cue(500, 2000, 'b'), cue(4000, 5000, 'c')])).toEqual([
      { start: 500, end: 1000, text: 'b' },
      { start: 1000, end: 2000, text: 'a\nb' },
      { start: 2000, end: 3000, text: 'a' },
      { start: 4000, end: 5000, text: 'c' },
    ]);
  });
});

describe('repeatFrom', () => {
  it('goes to the start of the line, or to the one before when it has only begun', () => {
    const cues = [cue(1000, 3000), cue(5000, 9000)];
    expect(repeatFrom(cues, 7000)).toBe(5000);
    expect(repeatFrom(cues, 5400)).toBe(1000);
    expect(repeatFrom(cues, 1300)).toBe(1000);
    expect(repeatFrom(cues, 200)).toBeNull();
    expect(repeatFrom([], 200)).toBeNull();
  });
});

describe('the second subtitle’s settings', () => {
  it('clamps what storage hands back and falls back on junk', () => {
    expect(readDual(undefined)).toEqual(DEFAULT_DUAL);
    expect(readDual({ lang: 'x"', place: 'left', size: 9, color: 'red', blur: 1 })).toEqual({
      ...DEFAULT_DUAL,
      size: 1.2,
    });
    const set = { lang: 'es', place: 'top', size: 0.7, color: '#64d2ff', blur: true };
    expect(readDual(set)).toEqual(set);
  });

  it('never gives both subtitles one colour', () => {
    const yellow = { ...DEFAULT_STYLE, color: '#ffd60a' };
    expect(secondColor(DEFAULT_STYLE, DEFAULT_DUAL)).toBe('#ffd60a');
    expect(secondColor(yellow, DEFAULT_DUAL)).toBe('#ffffff');
    expect(secondColor(DEFAULT_STYLE, { ...DEFAULT_DUAL, color: '#ffffff' })).toBe('#ffd60a');
  });
});
