import { describe, expect, it } from 'vitest';
import { stretches } from '../src/stretches.js';

const lines = (...at: number[]) => at.map((t) => [t, t + 2] as [number, number]);

describe('stretches', () => {
  it('begins where most is said among what was watched', () => {
    const film = lines(110, 114, 118, 122, 126, 400, 3000, 3002, 3004, 3006, 3008, 3010);
    expect(stretches(film, 300, 5000)[0]).toBe(102);
  });

  it('goes to the first line where nothing was said yet, and never past the end', () => {
    expect(stretches(lines(900, 905), 5, 5000)).toEqual([892]);
    expect(stretches(lines(95), 90, 100)).toEqual([40]);
    expect(stretches(lines(5), 0, 30)).toEqual([0]);
  });

  it('takes a few that do not overlap', () => {
    const film = lines(...Array.from({ length: 200 }, (_, i) => i * 4));
    const got = stretches(film, 600, 900).sort((a, b) => a - b);
    expect(got).toHaveLength(4);
    for (const [i, at] of got.entries())
      if (i) expect(at - (got[i - 1] as number)).toBeGreaterThanOrEqual(60);
  });
});
