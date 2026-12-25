import { describe, expect, it } from 'vitest';
import { concat, fromBytes, Reader } from '../src/audio/bytes.js';
import { readHeader } from '../src/audio/ebml.js';
import { boxes, parseMoof } from '../src/audio/mp4.js';
import { MkvSource, openUrl } from '../src/audio/sources.js';
import { media } from './fixtures.js';

/** test/media behind a server that answers Range, slowly enough for requests to overlap. */
function server(files: Record<string, Uint8Array> = {}) {
  const asked: string[] = [];
  let open = 0;
  const log = { asked, most: 0 };
  const fetchFn = (async (input: string, init?: { headers?: Record<string, string> }) => {
    const name = new URL(input).pathname.slice(1);
    const range = init?.headers?.range;
    asked.push(range ? `${name} ${range}` : name);
    log.most = Math.max(log.most, ++open);
    await new Promise((r) => setTimeout(r, 5));
    open--;
    const file = files[name] ?? media(name);
    const m = /bytes=(\d+)-(\d+)/.exec(range ?? '');
    if (!m) return new Response(file.slice());
    const part = file.slice(Number(m[1]), Number(m[2]) + 1);
    return new Response(part, {
      status: 206,
      headers: {
        'content-range': `bytes ${m[1]}-${Number(m[1]) + part.length - 1}/${file.length}`,
      },
    });
  }) as unknown as typeof fetch;
  return { fetchFn, log };
}

/** The bytes as a source that notes where each read starts. */
function logged(bytes: Uint8Array) {
  const src = fromBytes(bytes);
  const log: number[] = [];
  const read = src.read.bind(src);
  src.read = (a, b) => {
    log.push(a);
    return read(a, b);
  };
  return { src, log };
}

describe('opening a flat MP4', () => {
  it('waits for its index, not for the rest of a body that names no length', async () => {
    const file = media('sintel.mp4');
    let send!: (to: number) => void;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        let at = 0;
        send = (to) => {
          c.enqueue(file.slice(at, to));
          at = to;
        };
      },
    });
    const fetchFn = (async () => new Response(body)) as typeof fetch;
    const opening = openUrl('https://x.test/film.m4a', undefined, fetchFn);
    send(12_586); // ftyp and moov, to the byte
    const src = await opening;
    expect(src.duration).toBeCloseTo(20, 0);
    expect(src.codec.kind).toBe('aac');
    const second = src.chunks(0, 1);
    send(40_000);
    expect((await second).length).toBeGreaterThan(40);
  });

  it('reads the index of a large file and no more', async () => {
    // Three megabytes of other things after it.
    const rest = new Uint8Array(3 << 20);
    rest.set([0, 48, 0, 0, 0x66, 0x72, 0x65, 0x65]);
    const film = concat([media('sintel.mp4'), rest]);
    const { fetchFn, log } = server({ 'film.mp4': film });
    const src = await openUrl('https://x.test/film.mp4', undefined, fetchFn);
    expect(src.duration).toBeCloseTo(20, 0);
    expect(log.asked).toEqual(['film.mp4 bytes=0-262143']);
  });

  it('still finds the fragments of a file without a sample table', async () => {
    const { fetchFn } = server();
    const src = await openUrl('https://x.test/sintel-frag.mp4', undefined, fetchFn);
    const all = await src.chunks(0, 20);
    expect(all[0]?.ts).toBeCloseTo(0, 1);
    expect(all.at(-1)?.ts).toBeGreaterThan(19);
    const times = all.map((c) => c.ts);
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });
});

describe('an MPEG-TS file', () => {
  it('sent whole and with no length told is opened once it is in', async () => {
    // Longer than what the first look reads.
    const file = concat([media('sintel.ts'), media('sintel.ts'), media('sintel.ts')]);
    const body = new ReadableStream<Uint8Array>({
      start: (c) => c.enqueue(file.slice(0, 600_000)),
      async pull(c) {
        await new Promise((r) => setTimeout(r, 20));
        c.enqueue(file.slice(600_000));
        c.close();
      },
    });
    const fetchFn = (async () => new Response(body)) as typeof fetch;
    const src = await openUrl('https://x.test/film.ts', undefined, fetchFn);
    expect(src.container).toBe('ts');
    expect(src.duration).toBeGreaterThan(1);
    expect((await src.chunks(0, 1)).length).toBeGreaterThan(10);
  });
});

describe('a stream', () => {
  it('opens on its init segment, then fetches a window side by side and nothing twice', async () => {
    const { fetchFn, log } = server();
    const src = await openUrl('https://x.test/hls-fmp4/index.m3u8', undefined, fetchFn);
    expect(log.asked).toEqual(['hls-fmp4/index.m3u8', 'hls-fmp4/init.mp4']);
    const [a, b] = await Promise.all([src.chunks(0, 12), src.chunks(5, 19)]);
    expect(log.most).toBeGreaterThan(2);
    expect(new Set(log.asked).size).toBe(log.asked.length);
    expect(a.at(-1)?.ts).toBeGreaterThan(11.9);
    const times = b.map((c) => c.ts);
    expect(times).toEqual([...times].sort((x, y) => x - y));
    // A frame keeps its own bytes alive, not the segment it came in.
    expect(a.every((c) => c.data.buffer.byteLength === c.data.length)).toBe(true);
  });

  it('gives whole segments near a stretch when any sound about there will do', async () => {
    const { fetchFn, log } = server();
    const src = await openUrl('https://x.test/hls-fmp4/index.m3u8', undefined, fetchFn);
    // Segments start at 0, 5.9, 9.5, 13.5 and 16.
    const near = await src.chunks(9, 15, undefined, true);
    expect(log.asked.slice(2)).toEqual(['hls-fmp4/seg002.m4s', 'hls-fmp4/seg003.m4s']);
    expect(near[0]?.ts).toBeCloseTo(9.5, 0);
    expect(near.at(-1)?.ts).toBeCloseTo(16, 0);
    // Of segments much longer than the stretch only that is given.
    const short = await src.chunks(6, 7, undefined, true);
    expect(short.at(-1)?.ts).toBeLessThan(7);
  });

  it('with two soundtracks is read in the one that is asked for, from either manifest', async () => {
    const { fetchFn } = server();
    const read = async (name: string, lang: string) => {
      const src = await openUrl(`https://x.test/dub/${name}`, { lang }, fetchFn);
      const chunks = await src.chunks(20, 40);
      return { sound: src.sound, chunks: chunks.map((c) => [c.ts.toFixed(2), c.data.length]) };
    };
    const [hls, dash] = [await read('master.m3u8', 'es'), await read('manifest.mpd', 'es')];
    expect(dash.chunks).toEqual(hls.chunks);
    expect(hls.chunks.length).toBeGreaterThan(900);
    const [other, too] = [await read('master.m3u8', 'en'), await read('manifest.mpd', 'eng')];
    expect(too.chunks).toEqual(other.chunks);
    expect(other.chunks).not.toEqual(hls.chunks);
    expect([hls.sound, other.sound, dash.sound, too.sound]).toEqual([
      'Doblaje',
      'Original',
      '1',
      '0',
    ]);
  });

  it('refused says so, and does not read the page it was sent instead', async () => {
    // What a script feeds the element cannot be fetched at all, and that alone says nothing.
    const fed = openUrl('blob:https://x.test/1', undefined, () => Promise.reject(new TypeError()));
    await expect(fed).rejects.toThrow('address of the stream as `source`');
    const fetchFn = (async () => new Response('Forbidden', { status: 403 })) as typeof fetch;
    for (const url of ['https://x.test/a.m3u8', 'https://x.test/a.mpd'])
      await expect(openUrl(url, undefined, fetchFn)).rejects.toThrow(`${url} answered 403`);
  });

  it('asks for no more of a window nobody waits for', async () => {
    const { fetchFn, log } = server();
    const src = await openUrl('https://x.test/hls-fmp4/index.m3u8', undefined, fetchFn);
    const before = log.asked.length;
    const stop = new AbortController();
    stop.abort();
    await expect(src.chunks(0, 20, stop.signal)).rejects.toThrow();
    expect(log.asked).toHaveLength(before);
  });

  it('lets go of the segments nobody reads again', async () => {
    const { fetchFn, log } = server();
    const src = await openUrl('https://x.test/hls-fmp4/index.m3u8', undefined, fetchFn);
    await src.chunks(0, 20);
    const before = log.asked.length;
    src.trim?.([[10, 20]]);
    await src.chunks(12, 18);
    expect(log.asked).toHaveLength(before);
    await src.chunks(1, 2);
    expect(log.asked).toHaveLength(before + 1);
  });
});

describe('a Matroska file with attachments', () => {
  it('is opened without reading them', async () => {
    const file = media('sintel-aac.mkv');
    const h = await readHeader(new Reader(fromBytes(file)));
    const at = h?.firstCluster ?? 0;
    const size = 3_000_000;
    const fonts = new Uint8Array(12 + size);
    fonts.set([
      0x19,
      0x41,
      0xa4,
      0x69,
      0x01,
      0,
      0,
      0,
      0,
      (size >> 16) & 255,
      (size >> 8) & 255,
      size & 255,
    ]);
    const whole = new Uint8Array(file.length + fonts.length);
    whole.set(file.subarray(0, at));
    whole.set(fonts, at);
    whole.set(file.subarray(at), at + fonts.length);
    const src = fromBytes(whole);
    const read = src.read.bind(src);
    let bytes = 0;
    src.read = async (a, b) => {
      const got = await read(a, b);
      bytes += got.length;
      return got;
    };
    const again = await readHeader(new Reader(src, 4096));
    expect(again?.tracks.length).toBe(h?.tracks.length);
    expect(again?.firstCluster).toBe(at + fonts.length);
    expect(bytes).toBeLessThan(100_000);
  });
});

describe('a stretch of a Matroska file', () => {
  it('is read without the cluster behind it', async () => {
    const file = logged(media('sintel-excerpt.mkv'));
    const mkv = await new MkvSource(new Reader(file.src)).open();
    const got = await mkv.chunks(5, 8);
    expect(got.at(-1)?.ts).toBeGreaterThan(7.9);
    const { seen } = mkv as unknown as { seen: Map<number, number> };
    expect(seen.size).toBe(1);

    // Clusters start at 0, 5, 10 and so on. Two stretches side by side, a request for each.
    seen.clear();
    const { log } = file;
    log.length = 0;
    const [near, late] = await Promise.all([
      mkv.chunks(9.5, 18.5, undefined, true),
      mkv.chunks(41, 50, undefined, true),
    ]);
    expect(log).toHaveLength(2);
    expect([...seen.values()].map(Math.round).sort((a, b) => a - b)).toEqual([10, 15, 40, 45]);
    expect([near[0], near.at(-1)].map((c) => Math.round(c?.ts ?? 0))).toEqual([10, 20]);
    expect([late[0], late.at(-1)].map((c) => Math.round(c?.ts ?? 0))).toEqual([40, 50]);
  });
});

describe('a Matroska file with no Cues', () => {
  it('goes on from the clusters it has read, not from the first one again', async () => {
    const { src, log: starts } = logged(media('sintel-aac.mkv'));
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
