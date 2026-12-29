import type { Cue } from '@subtitledb/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Late } from '../src/late.js';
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

const cue = (start: number, end: number, text = 'a line that was said'): Cue => ({
  start,
  end,
  text,
});

it('shows a line that is late for as long as it takes to read, once', () => {
  const late = new Late();
  const old = cue(1000, 2000);
  const said = cue(100_000, 102_000);
  const now = 103_000;
  expect(late.draw([old, said], now)).toEqual([old, { ...said, end: now + 1200 }]);
  // The larger model writes it again, with nothing there for a moment.
  expect(late.draw([old], now + 500)).toEqual([old]);
  const again = cue(100_100, 101_900);
  expect(late.draw([old, again], now + 1500)).toEqual([old, again]);
});

it('leaves a line that was there in time as it is, and shows two late ones at most', () => {
  const late = new Late();
  const soon = cue(105_000, 107_000);
  expect(late.draw([soon], 103_000)).toEqual([soon]);
  expect(late.draw([soon], 109_000)).toEqual([soon]);
  const three = [cue(110_000, 111_000), cue(111_000, 112_000), cue(112_000, 113_000)];
  const ends = late.draw([soon, ...three], 114_000).map((c) => c.end);
  expect(ends).toEqual([107_000, 111_000, 115_200, 115_200]);
});
