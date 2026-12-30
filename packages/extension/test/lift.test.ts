import { describe, expect, it } from 'vitest';
import { kept } from '../src/lift.js';

const video = { left: 100, top: 50, right: 900, bottom: 500 };
const lines = { left: 400, top: 440, right: 600, bottom: 480 };

describe('lines that were dragged', () => {
  it('are as far away on a video of any size', () => {
    expect(kept({ x: 0.1, y: -0.5 }, lines, video)).toEqual({ x: 80, y: -225 });
  });
  it('stay on the video, also where the next line is longer', () => {
    expect(kept({ x: 1, y: 1 }, lines, video)).toEqual({ x: 300, y: 20 });
    expect(kept({ x: -1, y: -1 }, lines, video)).toEqual({ x: -300, y: -390 });
    expect(kept({ x: 0.3, y: 0 }, { ...lines, left: 150, right: 850 }, video)).toEqual({
      x: 50,
      y: 0,
    });
  });
  it('are not moved where they do not fit at all', () => {
    expect(kept({ x: 0.5, y: 0 }, { ...lines, left: 0, right: 1000 }, video).x).toBe(0);
  });
});
