import { afterEach, expect, it } from 'vitest';
import { streams } from '../src/streams.js';

afterEach(() => {
  globalThis.__tsdbStreams = undefined;
  globalThis.__tsdbTurned = undefined;
});

it('tries what the page read for this film before what it read for the last one', () => {
  const was = (url: string, at: number) => ({ url, at });
  globalThis.__tsdbStreams = [
    was('ep1/main', 1000),
    was('ep1/sound', 1100),
    was('ep2/main', 900_000),
    was('ep2/sound', 902_000),
  ];
  expect(streams()[0]).toBe('ep1/main');
  // The next episode is put in the same player. Its playlist was read a little before.
  globalThis.__tsdbTurned = [500, 901_000];
  expect(streams()).toEqual(['ep2/main', 'ep2/sound', 'ep1/main', 'ep1/sound']);
  // An ad, and the film again.
  globalThis.__tsdbTurned = [500, 901_000, 1_300_000, 1_330_000];
  expect(streams()[0]).toBe('ep2/main');
});
