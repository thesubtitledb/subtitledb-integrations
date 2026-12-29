import { beforeAll, describe, expect, it, vi } from 'vitest';
import { isFilm, mainFilm } from '../src/film.js';

const video = (more: object = {}, width = 800) =>
  ({
    duration: 5400,
    paused: true,
    isConnected: true,
    clientWidth: width,
    clientHeight: 450,
    getBoundingClientRect: () => ({ width }),
    ...more,
  }) as unknown as HTMLVideoElement;

beforeAll(() => vi.stubGlobal('innerWidth', 1300));

describe('what the bar is offered on', () => {
  it('takes a film, one that is not loaded yet, and a broadcast', () => {
    expect(isFilm(video())).toBe(true);
    expect(isFilm(video({ duration: Number.NaN }))).toBe(true);
    expect(isFilm(video({ duration: Number.POSITIVE_INFINITY }))).toBe(true);
  });

  it('leaves out a clip, a small one, a decoration and a camera', () => {
    expect(isFilm(video({ duration: 100 }))).toBe(false);
    expect(isFilm(video({}, 300))).toBe(false);
    expect(isFilm(video({ duration: Number.NaN, muted: true, loop: true }))).toBe(false);
    expect(isFilm(video({ srcObject: { getTracks: () => [] } }))).toBe(false);
  });

  it('is on the one that plays, or on the largest', () => {
    const small = video({}, 500);
    const large = video({}, 900);
    const plays = video({ paused: false }, 600);
    expect(mainFilm([small, large])).toBe(large);
    expect(mainFilm([small, large, plays])).toBe(plays);
    expect(mainFilm([video({ duration: 20 }), video({ isConnected: false })])).toBeUndefined();
  });
});
