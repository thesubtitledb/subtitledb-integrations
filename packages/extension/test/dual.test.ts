import type { Cue } from '@subtitledb/core';
import { describe, expect, it } from 'vitest';
import { repeatFrom, stacked, together } from '../src/cues.js';
import { DEFAULT_DUAL, DEFAULT_STYLE, readDual, secondColor } from '../src/shared.js';

const cue = (start: number, end: number, text = `${start}`): Cue => ({ start, end, text });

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
