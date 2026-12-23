import { describe, expect, it } from 'vitest';
import { fromBytes, Reader } from '../src/audio/bytes.js';
import { boxes, parseMoof } from '../src/audio/mp4.js';
import { MkvSource } from '../src/audio/sources.js';
import { media } from './fixtures.js';

describe('a Matroska file with no Cues', () => {
  it('goes on from the clusters it has read, not from the first one again', async () => {
    const src = fromBytes(media('sintel-aac.mkv'));
    const starts: number[] = [];
    const read = src.read.bind(src);
    src.read = (a, b) => {
      starts.push(a);
      return read(a, b);
    };
    const mkv = await new MkvSource(new Reader(src, 64)).open();
    const { h } = mkv as unknown as { h: { cues: unknown[]; firstCluster: number } };
    h.cues = [];

    const whole = await mkv.chunks(0, 20);
    starts.length = 0;
    const late = await mkv.chunks(15, 18);
    expect(late.map((c) => c.ts)).toEqual(
      whole
        .filter((c) => c.ts >= 14.5 && c.ts < 18)
        .map((c) => c.ts)
        .slice(-late.length),
    );
    expect(late.at(-1)?.ts).toBeGreaterThan(17.9);
    expect(late[0]?.ts).toBeLessThanOrEqual(15);
    expect(Math.min(...starts)).toBeGreaterThan(h.firstCluster);
  });
});

describe('a fragment that names its data by file offset', () => {
  it('is read from the slice of the file it came in', () => {
    const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const box = (type: string, ...body: number[]) => [
      ...u32(8 + body.length),
      ...[...type].map((c) => c.charCodeAt(0)),
      ...body,
    ];
    const AT = 5000;
    const DATA = 100;
    // tfhd with base-data-offset (0x1) and a default size (0x10); trun of two samples.
    const tfhd = box('tfhd', 0, 0, 0, 0x11, ...u32(1), ...u32(0), ...u32(AT + DATA), ...u32(7));
    const trun = box('trun', 0, 0, 0, 0, ...u32(2));
    const u8 = new Uint8Array(box('moof', ...box('traf', ...tfhd, ...trun)));
    const moof = boxes(u8)[0];
    if (!moof) throw new Error('no moof');
    const samples = parseMoof(u8, moof, new Map(), AT)[0]?.samples;
    expect(samples?.map((s) => s.offset)).toEqual([DATA, DATA + 7]);
  });
});
