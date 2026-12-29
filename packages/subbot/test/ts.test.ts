import { describe, expect, it } from 'vitest';
import { TsDemuxer } from '../src/audio/ts.js';
import { media } from './fixtures.js';

/** Its audio again, in packets of so many bytes wherever a frame begins or ends. */
function cutUp(file: Uint8Array, size: number): Uint8Array {
  const d = new TsDemuxer();
  const frames = d.push(file).concat(d.end());
  const starts: Array<[at: number, ts: number]> = [];
  const all: number[] = [];
  for (const { data, ts } of frames) {
    const n = data.length + 7;
    starts.push([all.length, ts]);
    all.push(0xff, 0xf1, 0x50, 0x80 | (n >> 11), (n >> 3) & 255, ((n & 7) << 5) | 31, 0xfc);
    all.push(...data);
  }
  const packets: number[] = [];
  let audio = 0;
  for (let p = 0; p + 188 <= file.length; p += 188) {
    const pid = (((file[p + 1] ?? 0) & 31) << 8) | (file[p + 2] ?? 0);
    // The two tables, which name the audio's number.
    if (packets.length < 376 && (pid === 0 || pid === 0x1000))
      packets.push(...file.subarray(p, p + 188));
    if (
      (file[p + 1] ?? 0) & 64 &&
      file
        .subarray(p, p + 60)
        .join()
        .includes('0,0,1,192')
    )
      audio ||= pid;
  }
  for (let at = 0; at < all.length; at += size) {
    // The time of the first frame that begins in it. None does in some.
    const first = starts.find(([a]) => a >= at && a < at + size);
    const t = Math.round((first?.[1] ?? 0) * 90000);
    const time = [
      0x21 | ((t / 2 ** 29) & 14),
      (t >> 22) & 255,
      1 | ((t >> 14) & 254),
      (t >> 7) & 255,
    ];
    const pts = first ? [0x80, 5, ...time, 1 | ((t << 1) & 254)] : [0, 0];
    const head = [0, 0, 1, 192, 0, 0, 0x80, ...pts];
    const pes = [...head, ...all.slice(at, at + size)];
    for (let i = 0; i < pes.length; i += 184) {
      const part = pes.slice(i, i + 184);
      const room = 184 - part.length;
      const pad = room ? [room - 1, ...(room > 1 ? [0, ...Array(room - 2).fill(255)] : [])] : [];
      packets.push(
        0x47,
        (i ? 0 : 64) | (audio >> 8),
        audio & 255,
        room ? 0x30 : 0x10,
        ...pad,
        ...part,
      );
    }
  }
  return Uint8Array.from(packets);
}

describe('mpeg-ts', () => {
  it('puts a frame together that begins in one packet and ends in the next', () => {
    const file = media('sintel.ts');
    const whole = new TsDemuxer();
    const want = whole.push(file).concat(whole.end());
    for (const size of [150, 352, 1000]) {
      const d = new TsDemuxer();
      const got = d.push(cutUp(file, size)).concat(d.end());
      expect(got.length).toBe(want.length);
      expect(got.every((c, i) => Math.abs(c.ts - (want[i]?.ts ?? 0)) < 0.002)).toBe(true);
      expect(got.map((c) => c.data.length)).toEqual(want.map((c) => c.data.length));
    }
  });

  it('goes on from the frames before where a packet has no time', () => {
    const file = media('sintel.ts');
    // Every second packet of the audio loses its time.
    let n = 0;
    const bare = cutUp(file, 1000);
    for (let p = 0; p < bare.length; p += 188) {
      const at =
        bare
          .subarray(p, p + 60)
          .join()
          .split('0,0,1,192')[0]
          ?.split(',').length ?? 0;
      if ((bare[p + 1] ?? 0) & 64 && bare[p + at + 2] === 192 && n++ % 2) bare[p + at + 6] = 0;
    }
    expect(n).toBeGreaterThan(10);
    const d = new TsDemuxer();
    const got = d.push(bare).concat(d.end());
    for (let i = 1; i < got.length; i++)
      expect((got[i]?.ts ?? 0) - (got[i - 1]?.ts ?? 0)).toBeCloseTo(1024 / 44100, 2);
  });

  it('finds the ADTS audio stream and splits it into timed frames', () => {
    const d = new TsDemuxer();
    const chunks = d.push(media('sintel.ts')).concat(d.end());
    expect(d.codec).toMatchObject({
      kind: 'aac',
      codec: 'mp4a.40.2',
      sampleRate: 44100,
      channels: 2,
    });
    expect(d.codec?.description).toEqual(new Uint8Array([0x12, 0x10]));
    expect(chunks.length).toBeGreaterThan(850);
    for (let i = 1; i < chunks.length; i++) {
      expect((chunks[i]?.ts ?? 0) - (chunks[i - 1]?.ts ?? 0)).toBeGreaterThan(0);
    }
    const span = (chunks[chunks.length - 1]?.ts ?? 0) - (chunks[0]?.ts ?? 0);
    expect(span).toBeGreaterThan(19.5);
    expect(span).toBeLessThan(20.5);
  });

  it('produces the same frames fed one HLS segment at a time', () => {
    const whole = new TsDemuxer();
    const all = whole.push(media('sintel.ts')).concat(whole.end());
    const d = new TsDemuxer();
    let n = 0;
    for (const name of ['seg000', 'seg001', 'seg002', 'seg003', 'seg004']) {
      n += d.push(media(`hls-ts/${name}.ts`)).length;
    }
    n += d.end().length;
    expect(n).toBe(all.length);
  });

  it('finishes a PES packet cut across two pushes', () => {
    const u8 = media('sintel.ts');
    const cut = 188 * 400 + 50;
    const d = new TsDemuxer();
    const a = d.push(u8.subarray(0, cut));
    const b = d.push(u8.subarray(cut)).concat(d.end());
    const whole = new TsDemuxer();
    expect(a.length + b.length).toBe(whole.push(u8).concat(whole.end()).length);
  });
});
