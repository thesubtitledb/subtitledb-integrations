import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { asLong, isLive, lengthOf } from '../src/live.js';

beforeEach(() => vi.useFakeTimers({ toFake: ['performance'] }));
afterEach(() => vi.useRealTimers());

const video = (duration: number, more = {}) =>
  ({ currentSrc: 'blob:x', duration, srcObject: null, ended: false, ...more }) as {
    -readonly [K in keyof HTMLVideoElement]: HTMLVideoElement[K];
  };
/** Its length in each second. */
const watched = (lengths: number[]) => {
  const v = video(Number.NaN);
  return lengths.map((d) => {
    v.duration = d;
    const is = isLive(v);
    vi.advanceTimersByTime(1000);
    return is;
  });
};

it('takes a video without an end for a broadcast, once that is not only at its start', () => {
  const endless = Number.POSITIVE_INFINITY;
  expect(watched([endless, 600, 600, 600])).toEqual([false, false, false, false]);
  expect(watched([Number.NaN, endless, endless, endless])).toEqual([false, false, false, true]);
  // Some players have a number for it.
  expect(watched([2 ** 32, 2 ** 32, 2 ** 32]).at(-1)).toBe(true);
  // And when it is over it has a length.
  expect(watched([endless, endless, endless, 700]).at(-1)).toBe(false);
  // A camera or a call.
  const call = video(endless, { srcObject: { getTracks() {} } });
  isLive(call);
  vi.advanceTimersByTime(5000);
  expect(isLive(call)).toBe(false);
  expect(lengthOf(call)).toBe(0);
});

it('takes one that gets longer as it plays for a broadcast', () => {
  const grows = (by: number, every: number) =>
    watched(Array.from({ length: 40 }, (_, s) => 60 + by * Math.floor(s / every)));
  expect(grows(6, 6).at(-1)).toBe(true);
  expect(grows(6, 6).indexOf(true)).toBeLessThanOrEqual(12);
  expect(grows(2, 2).at(-1)).toBe(true);
  // With a minute of it there at first, that comes in a second or two.
  const [burst, after] = [
    [4, 30],
    [64, 64, 64, 64, 68, 68, 68, 68, 72, 72, 72, 72, 76],
  ];
  expect(watched([...burst, ...after]).at(-1)).toBe(true);
  // A film that loads, and one whose length is put right by a little.
  expect(grows(30, 1)).not.toContain(true);
  expect(grows(0.2, 4)).not.toContain(true);
});

it('knows how long a video is, and two broadcasts as the same', () => {
  expect(lengthOf(video(600))).toBe(600);
  expect(lengthOf(video(Number.NaN))).toBe(0);
  expect(lengthOf(video(Number.POSITIVE_INFINITY))).toBe(0);
  expect(asLong(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toBe(true);
  expect(asLong(600, 600.3)).toBe(true);
  expect(asLong(600, Number.POSITIVE_INFINITY)).toBe(false);
});
