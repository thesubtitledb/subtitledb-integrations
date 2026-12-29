import { describe, expect, it } from 'vitest';
import { next } from '../src/sound.js';

describe('next, where only what the player was given is there', () => {
  it('reads ahead of the viewer as far as there is any', () => {
    expect(next([[0, 40]], 0, 15, 2, 900)).toEqual({ at: 0, size: 15 });
    expect(next([[0, 40]], 25, 15, 2, 900)).toEqual({ at: 25, size: 15 });
  });

  it('waits where more is on its way', () => {
    expect(next([], 0, 15, 0, 900)).toBe('wait');
    expect(next([[0, 40]], 30, 15, 2, 900)).toBe('wait');
    expect(next([[0, 40]], 40, 15, 2, 900)).toBe('wait');
  });

  it('does not wait where the viewer has gone on from', () => {
    const spans = [
      [0, 40],
      [300, 340],
    ] as const;
    expect(next(spans, 30, 15, 310, 900)).toEqual({ at: 30, size: 10 });
    expect(next(spans, 40, 15, 310, 900)).toEqual({ at: 300, size: 15 });
    expect(next(spans, 330, 15, 310, 900)).toBe('wait');
    expect(next(spans, 340, 15, 5, 900)).toBeNull();
  });

  it('begins at the first part when the start is not there', () => {
    expect(next([[60, 100]], 0, 15, 65, 900)).toEqual({ at: 60, size: 15 });
  });

  it('takes what is left at the end of the film', () => {
    expect(next([[0, 899.5]], 890, 15, 2, 900)).toEqual({ at: 890, size: 9.5 });
  });
});
