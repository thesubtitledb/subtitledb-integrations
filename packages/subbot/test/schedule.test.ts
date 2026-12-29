import { describe, expect, it } from 'vitest';
import {
  BACK,
  Intervals,
  LEAST,
  LIVE,
  NEAR,
  nextWindow,
  phrase,
  QUALITY,
  qualityWorkers,
  type Span,
  within,
} from '../src/schedule.js';

const taken = (...spans: Span[]) => {
  const iv = new Intervals();
  for (const [a, b] of spans) iv.add(a, b);
  return iv;
};

describe('Intervals', () => {
  it('merges, answers containment and lists gaps', () => {
    const s = taken([0, 4], [4, 8], [10, 12]);
    expect(s.spans).toEqual([
      [0, 8],
      [10, 12],
    ]);
    expect(s.has(1, 7)).toBe(true);
    expect(s.has(7, 11)).toBe(false);
    expect(s.gaps(0, 20)).toEqual([
      [8, 10],
      [12, 20],
    ]);
    expect(s.until(3)).toBe(8);
    expect(s.until(9)).toBe(9);
    expect(s.total()).toBe(10);
  });

  it('says where the uncovered stretch before a time starts', () => {
    const s = taken([0, 4], [10, 12]);
    expect(s.since(9)).toBe(4);
    expect(s.since(11)).toBe(11);
    expect(s.since(20)).toBe(12);
    expect(new Intervals().since(5)).toBe(0);
  });
});

describe('nextWindow', () => {
  it('starts no window past the lead, and ends one that starts before it in a pause', () => {
    const plan = { ...LIVE, lead: 60 };
    expect(nextWindow(10, taken([0, 69]), 600, plan)).toEqual({ t0: 69, t1: 84 });
    expect(nextWindow(10, taken([0, 70]), 600, plan)).toBeNull();
    expect(nextWindow(11, taken([0, 70]), 600, plan)?.t0).toBe(70);
  });
  it('starts a little before the playhead, for the line being said there', () => {
    expect(nextWindow(10, taken(), 600, LIVE)).toEqual({
      t0: 10 - BACK,
      t1: 10 + LIVE.size,
      at: 10,
    });
    // Not into what is covered, and not before the file.
    expect(nextWindow(10, taken([0, 9.5]), 600, LIVE)?.t0).toBe(9.5);
    expect(nextWindow(0.5, taken(), 600, LIVE)?.t0).toBe(0);
    expect(nextWindow(0, taken(), 600, LIVE)).toEqual({ t0: 0, t1: LIVE.size });
  });

  it('goes on where the last one was cut, with no lead limit', () => {
    expect(nextWindow(10, taken([8, 14.3]), 600, LIVE)).toEqual({
      t0: 14.3,
      t1: 14.3 + LIVE.size,
    });
    expect(nextWindow(10, taken([8, 400]), 600, LIVE)?.t0).toBe(400);
    expect(nextWindow(10, taken([8, 600]), 600, LIVE)).toBeNull();
    expect(nextWindow(10, taken([8, 40]), 600, { ...LIVE, lead: 30 })).toBeNull();
  });

  it('is bounded by the file and what comes next', () => {
    expect(nextWindow(598, taken([0, 598]), 600, LIVE)).toEqual({
      t0: 598,
      t1: 600,
      last: true,
    });
    expect(nextWindow(10, taken([0, 10], [13, 40]), 600, LIVE)).toEqual({
      t0: 10,
      t1: 13,
      last: true,
    });
  });

  it('fills what is behind the playhead last, and only when told to', () => {
    const done = taken([100, 600]);
    expect(nextWindow(100, done, 600, QUALITY)).toBeNull();
    expect(nextWindow(100, done, 600, QUALITY, true)).toEqual({ t0: 0, t1: QUALITY.size });
    expect(nextWindow(100, taken([100, 130]), 600, QUALITY, true)?.t0).toBe(130);
    expect(nextWindow(100, taken([0, 600]), 600, QUALITY, true)).toBeNull();
    // What goes first does wherever it is.
    const first: Span[] = [[20, 60]];
    expect(nextWindow(100, taken([50, 130]), 600, LIVE, false, first)).toEqual({ t0: 20, t1: 35 });
    expect(nextWindow(100, taken([20, 130]), 600, LIVE, false, first)?.t0).toBe(130);
    // Half a second on either side of the playhead is no work, but both are.
    const rest = { t0: 99.7, t1: 100.4, last: true };
    expect(nextWindow(100, taken([0, 99.7], [100.4, 600]), 600, QUALITY, true)).toEqual(rest);
  });
});

describe('phrase', () => {
  const said: Span[] = [
    [1, 2.6],
    [3, 5],
    [5.6, 7.2],
  ];

  it('leaves out the silence before the first word and ends in the last pause', () => {
    const c = phrase(said, 8);
    expect(c?.from).toBeCloseTo(0.8);
    expect(c?.to).toBeGreaterThan(7.2);
    expect(c?.to).toBeLessThan(8);
    expect(c?.paused).toBe(true);
  });

  it('ends in the first pause when a line is wanted soon', () => {
    const c = phrase(said, 8, { soon: LEAST });
    expect(c?.to).toBeGreaterThan(2.6);
    expect(c?.to).toBeLessThan(3);
    // A word on its own is not a phrase.
    const blip: Span[] = [[0.5, 0.9], ...said];
    expect(phrase(blip, 8, { soon: LEAST })?.to).toBeGreaterThan(2.6);
    expect(phrase(said, 8, { soon: 3 })?.to).toBeGreaterThan(5);
  });

  it('does not take the edge of the window for a pause', () => {
    const c = phrase(
      [
        [0, 5],
        [5.4, 7.9],
      ],
      8,
    );
    expect(c?.to).toBeGreaterThan(5);
    expect(c?.to).toBeLessThan(5.4);
    expect(phrase([[0, 8]], 8)).toEqual({ from: 0, to: 8, paused: false });
  });

  it('cuts talk that goes on in the second half, or not in a pause at all', () => {
    const on: Span[] = [
      [0.5, 2.5],
      [3, 8],
    ];
    expect(phrase(on, 8)).toMatchObject({ to: 8, paused: false });
    // Nothing is left for another window: no cut, and no short one after it.
    expect(phrase(on, 8, { last: true })).toMatchObject({ to: 8, paused: true });
    expect(phrase([[0.5, 2.5]], 8)?.to).toBeCloseTo(2.8);
  });

  it('starts again at the first word when the window opened in silence and the talk goes on', () => {
    const on: Span[] = [
      [5, 6.8],
      [7, 8],
    ];
    expect(phrase(on, 8)).toEqual({ from: 4.8, to: 4.8, paused: true });
    // A viewer who waits gets the phrase there is.
    expect(phrase(on, 8, { soon: LEAST })?.to).toBeCloseTo(6.9);
    expect(phrase([[5, 8]], 8, { soon: LEAST })).toEqual({ from: 4.8, to: 4.8, paused: true });
    expect(phrase([[5, 7.5]], 8)?.to).toBeCloseTo(7.8);
  });

  it('skips a line that was over before the playhead, not the one it lands in', () => {
    const c = phrase(said, 8, { soon: LEAST, at: 2.8 });
    expect(c?.from).toBeCloseTo(2.8);
    expect(phrase(said, 8, { soon: LEAST, at: 2 })?.from).toBeCloseTo(0.8);
    expect(phrase(said, 8, { at: 7.5 })).toBeNull();
    expect(phrase([], 8)).toBeNull();
  });
});

describe('within', () => {
  it('keeps a window inside what a player has loaded, with time left to write it', () => {
    expect(within(6)).toBe(4);
    expect(within(0)).toBe(NEAR);
    expect(within(35)).toBe(LIVE.size);
    expect(within(Number.POSITIVE_INFINITY)).toBe(LIVE.size);
  });
});

describe('qualityWorkers', () => {
  it('scales with cores and stays off on a small machine', () => {
    expect(qualityWorkers(2, undefined)).toBe(0);
    expect(qualityWorkers(4, 8)).toBe(0);
    expect(qualityWorkers(8, 8)).toBe(2);
    expect(qualityWorkers(16, 32)).toBe(3);
    expect(qualityWorkers(16, 2)).toBe(0);
  });
});
