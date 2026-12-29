import { describe, expect, it, vi } from 'vitest';
import { concat } from '../src/audio/bytes.js';
import type { EncodedChunk } from '../src/audio/codec.js';
import { FedSource, type Piece } from '../src/audio/fed.js';
import { openBlob, type Source } from '../src/audio/sources.js';
import { media } from './fixtures.js';

const buf = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
const piece = (u: Uint8Array, more: Partial<Piece> = {}): Piece =>
  ({ buffer: 0, data: buf(u), offset: 0, ...more }) as Piece;
/** Cut anywhere, as a player that streams its pieces does. */
const cut = (u: Uint8Array, size: number) =>
  Array.from({ length: Math.ceil(u.length / size) }, (_, i) =>
    u.subarray(i * size, (i + 1) * size),
  );
const file = async (name: string): Promise<Source> => openBlob(new Blob([buf(media(name))]));
const sums = (c: EncodedChunk[]) => c.map(({ data }) => `${data.length}:${data[0]}:${data.at(-1)}`);
const opus = (n: number) => media(`hls-opus/seg${String(n).padStart(3, '0')}.m4s`);

async function fed(pieces: Piece[], onHas?: (s: Array<[number, number]>) => void) {
  const s = new FedSource(onHas);
  for (const p of pieces) await s.add(p);
  return s;
}

describe('FedSource', () => {
  it.each([
    ['sintel-frag.mp4', 5000],
    ['sintel-frag.mp4', 1e9],
    ['sintel-excerpt.webm', 7001],
    ['sintel-opus.webm', 1e9],
  ])('gives the frames of %s, cut every %i bytes, as the file does', async (name, size) => {
    const s = await fed([...cut(media(name), size).map((u) => piece(u)), { ended: true }]);
    const whole = await file(name);
    const want = await whole.chunks(2, 5);
    const got = await s.chunks(2, 5);
    expect(want.length).toBeGreaterThan(50);
    expect(s.codec).toMatchObject({ kind: whole.codec.kind, channels: whole.codec.channels });
    // Which frames are at the edges is not the same everywhere.
    expect(sums(want)).toEqual(expect.arrayContaining(sums(got).slice(5, -5)));
    const mid = got[60] as EncodedChunk;
    const same = want[sums(want).indexOf(sums([mid])[0] as string)] as EncodedChunk;
    expect(mid.ts).toBeCloseTo(same.ts, 2);
  });

  it('takes pieces in any order, with the time the player adds to them', async () => {
    const has = vi.fn();
    const init = media('hls-opus/init.mp4');
    const at = (n: number, offset = 100) => piece(opus(n), { offset });
    const s = await fed([piece(init), at(4), at(0), at(1)], has);
    const spans = has.mock.lastCall?.[0] as Array<[number, number]>;
    expect(spans).toHaveLength(2);
    expect(spans[0]?.[0]).toBeCloseTo(100, 0);
    const got = await s.chunks(100, 101);
    expect(got[0]?.ts).toBeGreaterThanOrEqual(99.9);
    expect(got.map((c) => c.ts)).toEqual(got.map((c) => c.ts).sort((a, b) => a - b));
  });

  it('has a part once when it is loaded again', async () => {
    const init = media('hls-opus/init.mp4');
    const once = await fed([piece(init), piece(opus(0)), piece(opus(1))]);
    const twice = await fed([
      piece(init),
      piece(opus(0)),
      piece(opus(1)),
      piece(init),
      piece(opus(0)),
    ]);
    expect(sums(await twice.chunks(0, 1))).toEqual(sums(await once.chunks(0, 1)));
  });

  it('waits for what the player has not been given yet', async () => {
    const s = await fed([piece(media('hls-opus/init.mp4')), piece(opus(0))]);
    let got: EncodedChunk[] | null = null;
    const more = s.chunks(0, 12).then((c) => {
      got = c;
    });
    await s.add(piece(opus(1), { fresh: true }));
    await Promise.resolve();
    expect(got).toBeNull();
    for (let i = 2; i < 5; i++) await s.add(piece(opus(i)));
    await s.add({ ended: true });
    await more;
    expect((got as unknown as EncodedChunk[]).length).toBeGreaterThan(20);

    const ac = new AbortController();
    const late = s.chunks(500, 510, ac.signal);
    ac.abort();
    await expect(s.chunks(900, 910, ac.signal)).rejects.toThrow();
    await late.catch(() => {});
  });

  it('leaves the middle of something out, and goes on with the next whole piece', async () => {
    const [, tail] = [opus(1).subarray(0, 50), opus(1).subarray(50)];
    const has = vi.fn();
    await fed(
      [
        piece(media('hls-opus/init.mp4')),
        piece(opus(0)),
        piece(tail as Uint8Array, { fresh: true }),
        piece(opus(2)),
      ],
      has,
    );
    expect(has).toHaveBeenCalledTimes(2);
  });

  it('takes a hole in a broadcast for one, and says how long that was when it ends', async () => {
    const init = media('hls-opus/init.mp4');
    const has = vi.fn();
    const hour = { offset: 360_000 };
    const s = new FedSource(has, true);
    for (const p of [piece(init), piece(opus(0), hour), piece(opus(3), hour)]) await s.add(p);
    expect(has.mock.lastCall?.[0]).toHaveLength(1);
    // Nothing is waited for in it.
    expect(await s.chunks(360_005, 360_010)).toEqual([]);
    expect(s.duration).toBe(0);
    await s.add({ ended: true });
    expect(s.duration).toBeCloseTo(360_016, 0);
    // The player was only waiting.
    await s.add(piece(opus(4), hour));
    expect(s.duration).toBe(0);
  });

  it('keeps of a broadcast what is still to be heard, and so much of that', async () => {
    const s = new FedSource(() => {}, true);
    const count = async () => (await s.chunks(0, 8)).length;
    await s.add(piece(media('hls-opus/init.mp4')));
    for (const n of [0, 1, 2]) await s.add(piece(opus(n)));
    const all = await count();
    s.trim([[5, 1e9]]);
    expect(await count()).toBeLessThan(all * 0.6);

    const has = vi.fn();
    const long = new FedSource(has, true);
    await long.add(piece(media('hls-opus/init.mp4')));
    // Nobody heard any of it: 1200 pieces of 30 kB.
    for (let i = 0; i < 1200; i++) await long.add(piece(opus(1), { offset: i * 4 }));
    const [[from, to] = [0, 0]] = (has.mock.lastCall?.[0] ?? []) as Array<[number, number]>;
    expect(to).toBeCloseTo(4804, 0);
    expect(from).toBeGreaterThan(500);
  }, 60_000);

  it('goes on in another kind of file', async () => {
    const s = new FedSource();
    const add = (data: Uint8Array, offset: number, fresh: boolean) =>
      s.add({ buffer: 0, data: data.slice().buffer as ArrayBuffer, offset, fresh });
    await add(media('hls-opus/init.mp4'), 0, true);
    await add(media('hls-opus/seg000.m4s'), 0, false);
    await add(media('sintel-opus.webm'), 1000, true);
    expect((await s.chunks(1002, 1010)).length).toBeGreaterThan(100);
  });

  it('finds the sound beside a picture', async () => {
    const parts = ['init.mp4', 'seg000.m4s', 'seg001.m4s'].map((p) => media(`hls-fmp4/${p}`));
    const s = await fed(cut(concat(parts), 9000).map((u) => piece(u)));
    expect((await s.chunks(0, 1)).length).toBeGreaterThan(20);
  });
});
