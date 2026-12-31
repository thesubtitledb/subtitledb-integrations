import { RATE } from '@subtitledb/subbot/server';
import { describe, expect, it, vi } from 'vitest';
import { Ahead, place } from '../src/ahead.js';
import type { Heard } from '../src/sound.js';

/** A film whose every second is its own number. `short`: a read ends so many samples early. */
const film = (seconds: number, short = 0) =>
  vi.fn(async (at: number, size: number): Promise<Heard | null> => {
    const n = Math.round(Math.min(size, seconds - at) * RATE);
    if (n <= 0) return null;
    const last = at + size >= seconds;
    const pcm = Int16Array.from({ length: last ? n : n - short }, (_, i) =>
      Math.floor(at + i / RATE),
    );
    return { at, pcm, last };
  });
const seconds = (h: Heard | null) => [...new Set(h?.pcm)];

describe('Ahead', () => {
  it('gives any part of what it fetched, over the seams too, and reads nothing twice', async () => {
    const read = film(100);
    const a = new Ahead({ read, close() {} });
    a.fetch(15, 600);
    expect(read).toHaveBeenCalledTimes(3);
    const got = await a.read(28, 5);
    expect(got).toMatchObject({ at: 28, last: false });
    expect(got?.pcm.length).toBe(5 * RATE);
    expect(seconds(got)).toEqual([28, 29, 30, 31, 32]);
    expect(read).toHaveBeenCalledTimes(3);
    // Back into one that was read to its end.
    expect(seconds(await a.read(15, 15))).toHaveLength(15);
    expect(seconds(await a.read(26, 5))).toEqual([26, 27, 28, 29, 30]);
    expect(read).toHaveBeenCalledTimes(3);
    // The first stretch is let go of, and one more is under way.
    a.fetch(33, 600);
    expect(read.mock.calls.map(([at]) => at)).toEqual([15, 30, 45, 60]);
  });

  it('reads the start of the film in short stretches', async () => {
    const read = film(100);
    const a = new Ahead({ read, close() {} });
    a.fetch(0, 600);
    a.fetch(10, 600);
    expect(read.mock.calls).toEqual([
      [0, 5],
      [5, 5],
      [10, 5],
      [15, 15],
      [30, 15],
    ]);
  });

  it('leaves some out after a while, and reads all of it again from where it is told', async () => {
    const read = film(300);
    const a = new Ahead({ read, close() {} });
    a.skim(30, 60, 600);
    expect(read.mock.calls).toEqual([
      [30, 15],
      [45, 15],
      [60, 5],
      [80, 5],
      [100, 5],
    ]);
    // It ended a little early, and nothing is read twice for that.
    expect(place(64.95, 60)).toBe(80);
    a.skim(80, 60, 600);
    expect(read.mock.calls.slice(5).map(([at]) => at)).toEqual([120, 140, 160, 180]);
    a.fetch(105, 600);
    expect(read.mock.calls.slice(9)).toEqual([
      [105, 15],
      [125, 15],
    ]);
  });

  it('says where a stretch begins that begins later than asked', async () => {
    const read = film(100);
    const a = new Ahead({ read: (at, size) => read(at + 2, size), close() {} });
    a.fetch(0, 600);
    const got = await a.read(0, 5);
    expect(got?.at).toBe(2);
    expect(seconds(got)).toEqual([2, 3, 4, 5, 6]);
  });

  it('reads on by itself where nothing was fetched, and to the end of the film', async () => {
    const read = film(50);
    const a = new Ahead({ read, close() {} });
    a.fetch(0, 600);
    expect(seconds(await a.read(43, 5))).toEqual([43, 44, 45, 46, 47]);
    expect(await a.read(48, 5)).toMatchObject({ at: 48, last: true });
    expect(await a.read(50, 5)).toBeNull();
  });

  it('reads nothing twice from a place that is a fraction off a seam', async () => {
    const read = film(100);
    const a = new Ahead({ read, close() {} });
    a.fetch(15, 600);
    expect((await a.read(29.999999999999996, 5))?.pcm.length).toBe(5 * RATE);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('does not wait for the next stretch when it has enough', async () => {
    const read = film(100);
    const slow = (at: number, size: number) =>
      at < 15 ? read(at, size) : new Promise<null>(() => {});
    const a = new Ahead({ read: slow, close() {} });
    a.fetch(0, 600);
    expect(seconds(await a.read(12, 15, 1))).toEqual([12, 13, 14]);
  });

  it('leaves out nothing where a stretch comes a little short', async () => {
    const a = new Ahead({ read: film(100, 800), close() {} });
    a.fetch(0, 600);
    const got = await a.read(12, 6);
    expect(got?.pcm.length).toBeGreaterThan(5.9 * RATE);
    expect(seconds(got)).toEqual([12, 13, 14, 15, 16, 17]);
  });

  it('says so when the film cannot be read', async () => {
    const a = new Ahead({ read: async () => Promise.reject(new Error('gone')), close() {} });
    a.fetch(0, 600);
    await expect(a.read(0, 15)).rejects.toThrow('gone');
  });
});
