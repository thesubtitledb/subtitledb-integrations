import { describe, expect, it } from 'vitest';
import {
  type Box,
  boxes,
  chunksOf,
  extents,
  parseMoof,
  parseMoov,
  parseSidx,
  pickAudio,
  samplesBetween,
  sampleTable,
} from '../src/audio/mp4.js';
import { openBlob, SegmentedSource } from '../src/audio/sources.js';
import { media } from './fixtures.js';

function moovOf(u8: Uint8Array) {
  const moov = boxes(u8).find((b) => b.type === 'moov');
  if (!moov) throw new Error('no moov');
  return parseMoov(u8, moov);
}

describe('flat mp4', () => {
  const u8 = media('sintel.mp4');
  const movie = moovOf(u8);

  it('finds the AAC track with its config', () => {
    const track = pickAudio(movie);
    expect(track?.codec).toMatchObject({
      kind: 'aac',
      codec: 'mp4a.40.2',
      sampleRate: 44100,
      channels: 2,
    });
    // ffmpeg writes the two-byte config plus an explicit no-SBR extension.
    expect(track?.codec?.description?.length).toBeGreaterThanOrEqual(2);
    expect(track?.timescale).toBe(44100);
    // 20 s of 1024-sample frames, give or take the encoder's padding.
    expect(track?.samples.length).toBeGreaterThan(850);
    expect(track?.samples.length).toBeLessThan(880);
  });

  it('reads one second of samples by time, in one byte extent', () => {
    const track = pickAudio(movie);
    if (!track) throw new Error('no audio');
    const s = samplesBetween(track, 5, 6);
    expect(s.length).toBeGreaterThanOrEqual(42);
    expect(s.length).toBeLessThanOrEqual(45);
    const ex = extents(s);
    expect(ex).toHaveLength(1);
    const chunks = chunksOf(s, track, u8);
    expect(chunks).toHaveLength(s.length);
    expect(chunks[0]?.ts).toBeGreaterThanOrEqual(4.95);
    expect(chunks[0]?.ts).toBeLessThan(5.03);
    expect(chunks[1]?.ts ?? 0).toBeGreaterThan(chunks[0]?.ts ?? 0);
  });

  it('answers nothing past the end', () => {
    const track = pickAudio(movie);
    if (!track) throw new Error('no audio');
    expect(samplesBetween(track, 100, 101)).toHaveLength(0);
  });
});

describe('fragmented mp4', () => {
  const u8 = media('sintel-frag.mp4');
  const movie = moovOf(u8);

  it('has an empty sample table and trex defaults', () => {
    const track = pickAudio(movie);
    expect(track?.samples).toHaveLength(0);
    expect(track?.codec?.kind).toBe('aac');
  });

  it('reads every moof into timed samples that cover the file', () => {
    const track = pickAudio(movie);
    if (!track) throw new Error('no audio');
    const tracks = new Map(movie.tracks.map((t) => [t.id, t]));
    let n = 0;
    let lastDts = -1;
    for (const moof of boxes(u8).filter((b) => b.type === 'moof')) {
      for (const run of parseMoof(u8, moof, tracks)) {
        if (run.trackId !== track.id) continue;
        for (const s of run.samples) {
          expect(s.dts).toBeGreaterThan(lastDts);
          expect(s.offset + s.size).toBeLessThanOrEqual(u8.length);
          lastDts = s.dts;
          n++;
        }
      }
    }
    expect(n).toBeGreaterThan(850);
    expect(lastDts / track.timescale).toBeGreaterThan(19.5);
  });
});

describe('dash segments', () => {
  it('pairs an init segment with a media segment', () => {
    const init = media('dash/init-1.m4s');
    const seg = media('dash/chunk-1-00002.m4s');
    const movie = moovOf(init);
    const track = pickAudio(movie);
    if (!track) throw new Error('no audio');
    const tracks = new Map(movie.tracks.map((t) => [t.id, t]));
    const moof = boxes(seg).find((b) => b.type === 'moof');
    if (!moof) throw new Error('no moof');
    const runs = parseMoof(seg, moof, tracks);
    expect(runs).toHaveLength(1);
    const chunks = chunksOf(runs[0]?.samples ?? [], track, seg);
    expect(chunks.length).toBeGreaterThan(150);
    // The second 4 s segment starts at four seconds.
    expect(chunks[0]?.ts).toBeGreaterThan(3.9);
    expect(chunks[0]?.ts).toBeLessThan(4.1);
  });
});

describe('sidx', () => {
  it('reads a hand-made index', () => {
    const b = new Uint8Array([
      0, 0, 0, 44, 0x73, 0x69, 0x64, 0x78, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0x27, 0x10, 0, 0, 0, 0, 0,
      0, 0, 0, 0, 0, 0, 1, 0, 0, 0x10, 0, 0, 0, 0x4e, 0x20, 0x90, 0, 0, 0,
    ]);
    const box = boxes(b)[0];
    if (!box) throw new Error('no box');
    const sidx = parseSidx(b, box);
    expect(sidx).toEqual({
      timescale: 10000,
      earliest: 0,
      firstOffset: 0,
      refs: [{ size: 4096, dur: 20000 }],
    });
  });
});

describe('sample table', () => {
  const u32 = (n: number[]) => {
    const b = new Uint8Array(n.length * 4);
    const v = new DataView(b.buffer);
    for (const [i, x] of n.entries()) v.setUint32(i * 4, x);
    return b;
  };
  const box = (type: string, ...parts: Uint8Array[]) => {
    const body = parts.reduce((a, b) => a + b.length, 0);
    const out = new Uint8Array(8 + body);
    out.set(u32([8 + body]));
    out.set(new TextEncoder().encode(type), 4);
    let p = 8;
    for (const part of parts) {
      out.set(part, p);
      p += part.length;
    }
    return out;
  };

  // A phone or screen recording interleaves audio per video frame, so its stsc has a
  // run for nearly every chunk. Read once per chunk, that was 150k x 150k steps.
  it('maps 150k chunks with a run each in one pass', () => {
    const chunks = 150_000;
    const per = (c: number) => (c % 2 ? 2 : 1);
    const runs: number[] = [];
    let samples = 0;
    for (let c = 0; c < chunks; c++) {
      runs.push(c + 1, per(c), 1);
      samples += per(c);
    }
    const stbl = box(
      'stbl',
      box('stts', u32([0, 1, samples, 1024])),
      box('stsc', u32([0, chunks].concat(runs))),
      box('stsz', u32([0, 0, samples].concat(new Array<number>(samples).fill(10)))),
      box('stco', u32([0, chunks].concat(Array.from({ length: chunks }, (_, c) => c * 1000)))),
    );
    const root = boxes(stbl)[0];
    if (!root) throw new Error('no stbl');
    const t0 = performance.now();
    const s = sampleTable(stbl, root);
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(s).toHaveLength(225_000);
    expect(s.slice(0, 4).map((x) => x.offset)).toEqual([0, 1000, 1010, 2000]);
    expect(s[3]?.dts).toBe(3 * 1024);
    expect(s.at(-1)?.offset).toBe((chunks - 1) * 1000 + 10);
  });

  const table = (stts: number[], stsc: number[], stsz: number[], stco: number[]) => {
    const parts = Object.entries({ stts, stsc, stsz, stco });
    const stbl = box('stbl', ...parts.map(([type, n]) => box(type, u32([0, ...n]))));
    return sampleTable(stbl, boxes(stbl)[0] as Box);
  };
  const all = 0xffffffff;

  it('reads no more rows than a table has, whatever number it gives', () => {
    const s = table([all, all, 1024], [all, 1, 3, 1], [0, all, 10, 20, 30], [all, 500]);
    expect(s.map((x) => [x.offset, x.size, x.dts, x.dur])).toEqual([
      [500, 10, 0, 1024],
      [510, 20, 1024, 1024],
      [530, 30, 2048, 1024],
    ]);
  });

  it('refuses more samples of one size than any film has', () => {
    const n = (count: number) => () => table([1, all, 1], [1, 1, all, 1], [4, count], [1, 0]);
    expect(n(all)).toThrow(/more samples/);
    expect(n(6_000_000)).toThrow(/more samples/);
    // A day of AAC.
    expect(n(4_050_000)()).toHaveLength(4_050_000);
  });

  it.each([
    [16, [0, 124, 1, 2]],
    [8, [124, 2]],
    [4, [0xc2]],
  ])('reads sizes of %i bits', (bits, sizes) => {
    const stbl = box(
      'stbl',
      ...[box('stts', u32([0, 1, 2, 1024])), box('stsc', u32([0, 1, 1, 2, 1]))],
      ...[box('stz2', u32([0, bits, 2]), new Uint8Array(sizes)), box('stco', u32([0, 1, 50]))],
    );
    const first = bits === 4 ? 12 : 124;
    const second = bits === 16 ? 258 : 2;
    expect(sampleTable(stbl, boxes(stbl)[0] as Box)).toMatchObject([
      { offset: 50, size: first },
      { offset: 50 + first, size: second },
    ]);
  });

  it('puts the samples of the track together that is listened to, and of no other', async () => {
    const trak = (id: number, kind: string, entry: string, samples: number) => {
      const four = (t: string) => new TextEncoder().encode(t);
      const hdlr = box('hdlr', u32([0, 0]), four(kind), new Uint8Array(13));
      const stsd = box('stsd', u32([0, 1]), box(entry, new Uint8Array(28)));
      const stbl = box(
        'stbl',
        ...[stsd, box('stts', u32([0, 1, all, 1024])), box('stsc', u32([0, 1, 1, all, 1]))],
        ...[box('stsz', u32([0, 4, samples])), box('stco', u32([0, 1, 0]))],
      );
      const mdhd = box('mdhd', u32([0, 0, 0, 48000, 0, 0]));
      const mdia = box('mdia', mdhd, hdlr, box('minf', stbl));
      return box('trak', box('tkhd', u32([0, 0, 0, id])), mdia);
    };
    const movie = moovOf(
      box(
        'moov',
        ...[trak(1, 'vide', 'avc1', all), trak(2, 'soun', 'mp4a', 100)],
        ...[trak(3, 'soun', 'mp4a', all), trak(4, 'soun', 'sowt', all)],
      ),
    );
    // What no browser decodes is opened all the same, to say which format it is.
    const call = await openBlob(new Blob([box('moov', trak(1, 'soun', 'in24', all))]));
    expect(call.codec).toMatchObject({ kind: 'unknown', codec: 'in24' });
    const [picture, sound, other, pcm] = movie.tracks;
    expect(pickAudio(movie)).toBe(sound);
    expect(sound?.samples).toHaveLength(100);
    expect(() => other?.samples).toThrow(/more samples/);
    expect([picture?.samples, pcm?.codec?.kind, pcm?.samples]).toEqual([[], 'pcm', []]);
  });

  it('reads no more samples of all fragments in one piece than that has bytes', async () => {
    const init = media('hls-fmp4/init.mp4');
    const moov = boxes(init).find((b) => b.type === 'moov');
    if (!moov) throw new Error('no moov');
    const id = pickAudio(parseMoov(init, moov))?.id ?? 0;
    const tfhd = box('tfhd', u32([0x18, id, 1024, 1]));
    const moof = box('moof', box('traf', tfhd, box('trun', u32([0, all]))));
    const data = new Uint8Array(20_000);
    for (let i = 0; i < 100; i++) data.set(moof, i * moof.length);
    data.set(box('mdat', new Uint8Array(20_000 - 100 * moof.length - 8)), 100 * moof.length);
    const sidx = box('sidx', u32([0, 1, 1, 0, 0, 1, data.length, 1000, 0]));
    const film = await openBlob(new Blob([init.slice(), sidx, data]));
    expect((await film.chunks(0, 1e9)).length).toBeLessThan(20_200);
    const list = '#EXTM3U\n#EXT-X-MAP:URI="i"\n#EXTINF:9,\ns\n#EXT-X-ENDLIST';
    const files: Record<string, BodyInit> = { l: list, i: init.slice(), s: data };
    const fetchFn = async (url: string) => new Response(files[url.slice(-1)] as BodyInit);
    const hls = await new SegmentedSource('hls', fetchFn as typeof fetch).openHls(
      'https://x.test/l',
    );
    expect((await hls.chunks(0, 1e9)).length).toBeLessThan(20_200);
  });

  it('reads no more samples of a fragment than it has bytes', () => {
    // Size and duration of all samples in the tfhd, so that none has a row of its own.
    const tfhd = box('tfhd', u32([0x18, 1, 1024, 1]));
    const moof = (n: number) => box('moof', box('traf', tfhd, box('trun', u32([0, n]))));
    const read = (n: number, data: number) => {
      const u8 = new Uint8Array(moof(n).length + data);
      u8.set(moof(n));
      return parseMoof(u8, boxes(u8)[0] as Box, new Map())[0]?.samples ?? [];
    };
    expect(read(200_000, 200_000)).toHaveLength(200_000);
    expect(read(all, 1000).length).toBeLessThan(1100);
    // The index is made of the moof alone, and asks for the time of the first.
    expect(read(200_000, 0)[0]).toMatchObject({ dts: 0, dur: 1024 });
  });
});
