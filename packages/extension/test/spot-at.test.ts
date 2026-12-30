import { describe, expect, it } from 'vitest';
import { hangs, spotAt } from '../src/spot-at.js';

const room = { width: 800, height: 400 };

describe('where the label was dragged to', () => {
  it('stays on the video', () => {
    expect(spotAt({ x: 200, y: 300 }, room)).toEqual({ x: 0.25, y: 0.75 });
    expect(spotAt({ x: -50, y: 9000 }, room)).toEqual({ x: 0, y: 1 });
    // A label as wide as the video has nowhere to go.
    expect(spotAt({ x: 40, y: 10 }, { width: -5, height: 0 })).toEqual({ x: 0, y: 0 });
  });

  it('hangs on the side that is near, so its menu opens towards the middle', () => {
    expect(hangs({ x: 0, y: 0 }, room, 216, 900)).toEqual({ right: false, up: false, x: 0, y: 0 });
    expect(hangs({ x: 1, y: 1 }, room, 216, 900)).toEqual({ right: true, up: true, x: 0, y: 0 });
    expect(hangs({ x: 0.75, y: 0.25 }, room, 0, 900)).toEqual({
      right: true,
      up: false,
      x: 200,
      y: 100,
    });
  });

  it('gives the menu its room on a small video', () => {
    const small = { width: 200, height: 100 };
    expect(hangs({ x: 0.5, y: 0 }, small, 0, 300).x).toBe(100);
    expect(hangs({ x: 0.5, y: 0 }, small, 216, 300).x).toBe(84);
    expect(hangs({ x: 0.5, y: 0 }, small, 216, 200).x).toBe(0);
  });
});
