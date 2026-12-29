import { describe, expect, it } from 'vitest';
import { stretch } from '../src/stretches.js';

const lines = (...at: number[]) => at.map((t) => [t, t + 2] as const);

describe('stretch', () => {
  const film = lines(3, 30, 31, 32, 40, 100, 101, 102, 103, 500);

  it('takes the part with the most lines among those that are there', () => {
    expect(stretch(film, [[0, 60]], [], 10)).toEqual([29, 39]);
    expect(
      stretch(
        film,
        [
          [0, 60],
          [90, 120],
        ],
        [],
        10,
      ),
    ).toEqual([99, 109]);
    expect(stretch(film, [[0, 60]], [[29, 39]], 10)).toEqual([2, 12]);
  });

  it('stays inside the part', () => {
    expect(stretch(film, [[92, 103.5]], [], 10)).toEqual([93.5, 103.5]);
  });

  it('then takes what is left between, near a line, and never the same twice', () => {
    const heard: Array<[number, number]> = [];
    for (
      let p = stretch(film, [[0, 200]], heard, 10);
      p;
      p = stretch(film, [[0, 200]], heard, 10)
    ) {
      expect(p[1] - p[0]).toBeLessThanOrEqual(10);
      for (const [a, b] of heard)
        expect(Math.min(p[1], b) - Math.max(p[0], a)).toBeLessThanOrEqual(1);
      heard.push(p);
      expect(heard.length).toBeLessThan(25);
    }
    expect(Math.max(...heard.map((p) => p[1]))).toBeLessThan(150);
    expect(heard.length).toBeGreaterThan(10);
  });

  it('has nothing where too little is there', () => {
    expect(stretch(film, [[498, 501]], [], 10)).toBeNull();
    expect(stretch(film, [], [], 10)).toBeNull();
    expect(stretch(film, [[3000, 3100]], [], 10)).toBeNull();
  });
});
