import { createCipheriv } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AAC_RATES } from '../src/audio/codec.js';
import { openUrl } from '../src/audio/sources.js';
import { TsDemuxer } from '../src/audio/ts.js';
import { media, mediaText } from './fixtures.js';

/** Streams as hosts really have them: locked, joined out of parts, with clocks of their own. */

/** The fixtures' five segments, 20 s in all. */
const LONG = [5.916667, 3.583333, 4, 2.5, 4];
const ts = (i: number) => media(`hls-ts/seg00${i}.ts`);

type Files = Record<string, Uint8Array | string>;

/** `found`: where a playlist turns out to be, and what it names with it. */
function host(files: Files, found = 'https://x.test/v/list') {
  const asked: string[] = [];
  const fetchFn = (async (input: string, _: object, what?: string) => {
    const name = new URL(input).pathname.slice(3);
    asked.push(what === 'key' ? `the key ${name}` : name);
    const list = what === 'list';
    const file = list || input.startsWith(new URL('.', found).href) ? files[name] : undefined;
    const answer = new Response(file as BodyInit, { status: file ? 200 : 404 });
    return list ? Object.defineProperty(answer, 'url', { value: found }) : answer;
  }) as unknown as typeof fetch;
  return {
    open: (name = 'list.m3u8') => openUrl(`https://x.test/v/${name}`, undefined, fetchFn),
    asked,
  };
}

/** A playlist of segments, with a line before each where there is one. `say`: how long it says they are. */
const list = (names: string[], before: (i: number) => string = () => '', say = (d: number) => d) =>
  [
    '#EXTM3U',
    ...names.map((n, i) => `${before(i)}\n#EXTINF:${say(LONG[i % 5] as number)},\n${n}`),
    '#EXT-X-ENDLIST',
  ].join('\n');

/** Holds the frames between `from` and 19 s of the plain stream, `shift` seconds later. */
async function same(files: Files, shift: number, name?: string, from = 3) {
  const plain = host({
    'list.m3u8': mediaText('hls-ts/index.m3u8'),
    ...Object.fromEntries(LONG.map((_, i) => [`seg00${i}.ts`, ts(i)])),
  });
  const want = await (await plain.open()).chunks(from, 19);
  const got = await (await host(files).open(name)).chunks(from + shift, 19 + shift);
  expect(Math.abs(got.length - want.length)).toBeLessThan(4);
  // The same sound at the same time, not just some sound at any time.
  const key = (c: { data: Uint8Array }) => Buffer.from(c.data).toString('base64');
  const at = new Map(want.map((c) => [key(c), c.ts]));
  const off = got.map((c) => Math.abs(c.ts - shift - (at.get(key(c)) ?? c.ts)));
  expect(got.filter((c) => at.has(key(c))).length).toBeGreaterThan(want.length - 4);
  expect(Math.max(...off)).toBeLessThan(0.05);
}

/** The same packets, with a clock that says `by` seconds more, and starts again after 33 bits. */
function later(file: Uint8Array, by: number): Uint8Array {
  const u = file.slice();
  for (let p = 0; p < u.length; p += 188) {
    const q = p + 4 + ((u[p + 3] ?? 0) & 0x20 ? 1 + (u[p + 4] ?? 0) : 0);
    const first = (u[p + 1] ?? 0) & 0x40 && u[q] === 0 && u[q + 1] === 0 && u[q + 2] === 1;
    if (!first || !((u[q + 7] ?? 0) & 0x80)) continue;
    const b = [9, 10, 11, 12, 13].map((i) => BigInt(u[q + i] ?? 0));
    const [b0 = 0n, b1 = 0n, b2 = 0n, b3 = 0n, b4 = 0n] = b;
    const was =
      (((b0 >> 1n) & 7n) << 30n) | (((b1 << 7n) | (b2 >> 1n)) << 15n) | (b3 << 7n) | (b4 >> 1n);
    const t = (was + BigInt(Math.round(by * 90000))) % (1n << 33n);
    u[q + 9] = Number((b0 & 0xf1n) | ((t >> 30n) << 1n));
    u[q + 10] = Number((t >> 22n) & 0xffn);
    u[q + 11] = Number(((t >> 14n) & 0xfen) | 1n);
    u[q + 12] = Number((t >> 7n) & 0xffn);
    u[q + 13] = Number(((t << 1n) & 0xfen) | 1n);
  }
  return u;
}

/** The same packets without the first `n` pieces of its sound, a third of a second each. */
function mute(file: Uint8Array, n = Number.POSITIVE_INFINITY): Uint8Array {
  const u = file.slice();
  let seen = 0;
  for (let p = 0; p < u.length; p += 188) {
    const head = u[p + 1] ?? 0;
    if ((((head & 31) << 8) | (u[p + 2] ?? 0)) !== 257) continue;
    if (head & 64) seen++;
    // To the packets that hold nothing.
    if (seen <= n) u.set([head | 31, 255], p + 1);
  }
  return u;
}

/** Its audio without packets, as AAC of `rate`. */
function bare(file: Uint8Array, rate: number): Uint8Array {
  const d = new TsDemuxer();
  const frames = d.push(file).concat(d.end());
  const out = [0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 3, 1, 2, 3];
  for (const { data } of frames) {
    const n = data.length + 7;
    const f = AAC_RATES.indexOf(rate);
    out.push(
      0xff,
      0xf1,
      0x40 | (f << 2),
      0x80 | (n >> 11),
      (n >> 3) & 255,
      ((n & 7) << 5) | 31,
      0xfc,
    );
    out.push(...data);
  }
  return Uint8Array.from(out);
}

describe('an HLS stream', () => {
  it('locked with AES-128 is read, with an IV or by the number of the segment', async () => {
    const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
    const iv = (n: number) => n.toString(16).padStart(32, '0');
    const lock = (data: Uint8Array, n: number) => {
      const c = createCipheriv('aes-128-cbc', key, Buffer.from(iv(n), 'hex'));
      return Buffer.concat([c.update(data), c.final()]);
    };
    const names = LONG.map((_, i) => `${i}.m4s`);
    const segments: Files = { 'film.key': key };
    names.forEach((n, i) => {
      segments[n] = lock(media(`hls-fmp4/seg00${i}.m4s`), 7 + i);
    });
    const init = media('hls-fmp4/init.mp4');
    const map = '#EXT-X-MAP:URI="init.mp4"';
    const tag = '#EXT-X-KEY:METHOD=AES-128,URI="film.key"';
    const head = `#EXT-X-MEDIA-SEQUENCE:7\n${map}\n${tag}`;
    const byNumber = { 'init.mp4': init, 'list.m3u8': list(names, (i) => (i ? '' : head)) };
    // After a key with an IV the init segment is locked as well.
    const given = {
      'init.mp4': lock(init, 7),
      'list.m3u8': list(names, (i) => `${tag},IV=0x${iv(7 + i)}\n${i ? '' : map}`),
    };
    for (const files of [byNumber, given]) {
      await same({ ...segments, ...files }, 0);
      const { open, asked } = host({ ...segments, ...files });
      await (await open()).chunks(0, 20);
      expect(asked.filter((n) => n === 'the key film.key')).toHaveLength(1);
    }
  });

  it('locked any other way says so', async () => {
    const tag = '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://1"';
    const { open } = host({ 'list.m3u8': list(['0.ts'], () => tag), '0.ts': ts(0) });
    await expect(open()).rejects.toMatchObject({
      message: 'the audio is encrypted (SAMPLE-AES)',
      code: 'unsupported_codec',
    });
  });

  it('joined out of two films goes on where the second one starts its clock again', async () => {
    const files = Object.fromEntries(LONG.map((_, i) => [`${i}.ts`, ts(i)]));
    const names = Object.keys(files);
    const twice = list([...names, ...names], (i) => (i === 5 ? '#EXT-X-DISCONTINUITY' : ''));
    await same({ ...files, 'list.m3u8': twice }, 0);
    await same({ ...files, 'list.m3u8': twice }, 20);
  });

  it('may have a clock that runs out on the way', async () => {
    const by = 2 ** 33 / 90000 - 9;
    const files = Object.fromEntries(LONG.map((_, i) => [`${i}.ts`, later(ts(i), by)]));
    await same({ ...files, 'list.m3u8': list(Object.keys(files)) }, 0);
  });

  it.each([
    ['rounded up', Math.ceil],
    ['a twentieth short', (d: number) => 0.95 * d],
  ])('whose playlist has the lengths %s is read where its sound is', async (_, say) => {
    // Four minutes on one clock: by the end the playlist is twelve seconds off it.
    const files: Files = {};
    for (let i = 0; i < 60; i++) files[`${i}.ts`] = later(ts(i % 5), 20 * Math.floor(i / 5));
    files['list.m3u8'] = list(Object.keys(files), undefined, say);
    const { open, asked } = host(files);
    const src = await open();
    for (const from of [200, 100, 0]) {
      const times = (await src.chunks(from, from + 15)).map((c) => c.ts);
      const gaps = [...times, from + 15].map((t, i) => t - (times[i - 1] ?? from));
      expect(Math.max(...gaps)).toBeLessThan(0.1);
    }
    expect(new Set(asked).size).toBe(asked.length);
    expect(asked.length).toBeLessThan(30);
    // It ends where its sound does, or as listed when that is later.
    await src.chunks(src.duration - 15, src.duration);
    expect(src.duration).toBeCloseTo(Math.max(240, 12 * LONG.reduce((n, d) => n + say(d), 0)), 0);
  });

  it('in fragments may start its clock anywhere, and be opened far into the film', async () => {
    const files: Files = { 'init.mp4': media('hls-fmp4/init.mp4') };
    LONG.forEach((_, i) => {
      const f = Buffer.from(media(`hls-fmp4/seg00${i}.m4s`));
      // An hour more in every tfdt, of the picture and of the sound.
      for (let p = f.indexOf('tfdt'), n = 0; p > 0; p = f.indexOf('tfdt', p + 1), n++)
        f.writeBigUInt64BE(f.readBigUInt64BE(p + 8) + 3600n * (n % 2 ? 44100n : 12288n), p + 8);
      files[`${i}.m4s`] = f;
    });
    const names = Object.keys(files).slice(1);
    files['list.m3u8'] = list(names, (i) => (i ? '' : '#EXT-X-MAP:URI="init.mp4"'));
    await same(files, 0);
  });

  it('whose sound starts after the picture has it there, wherever it is opened', async () => {
    const files: Files = Object.fromEntries(LONG.map((_, i) => [`${i}.ts`, ts(i)]));
    files['list.m3u8'] = list(Object.keys(files));
    // Two seconds in, and in the second segment.
    for (const [n, from] of [
      [6, 3],
      [6, 12],
      [undefined, 7],
    ] as const)
      await same({ ...files, '0.ts': mute(ts(0), n) }, 0, undefined, from);

    const late = Buffer.from(media('hls-fmp4/seg000.m4s'));
    // Two seconds more in the last tfdt, which is of the sound.
    const at = late.lastIndexOf('tfdt') + 8;
    late.writeBigUInt64BE(late.readBigUInt64BE(at) + 88200n, at);
    const fmp4 = host({
      'init.mp4': media('hls-fmp4/init.mp4'),
      'late.m4s': late,
      'list.m3u8': list(['late.m4s'], () => '#EXT-X-MAP:URI="init.mp4"'),
    });
    const [first] = await (await fmp4.open()).chunks(0, 3);
    expect(first?.ts).toBeCloseTo(2, 1);
  });

  it('with a gap does not ask for what is not there', async () => {
    const files: Files = Object.fromEntries([0, 2, 3].map((i) => [`${i}.ts`, ts(i)]));
    files['list.m3u8'] = list(['0.ts', '1.ts', '2.ts', '3.ts'], (i) =>
      i === 1 ? '#EXT-X-GAP' : '',
    );
    const { open, asked } = host(files);
    const times = (await (await open()).chunks(0, 16)).map((c) => c.ts);
    expect(asked).not.toContain('1.ts');
    expect(times.filter((t) => t > 6 && t < 9.3)).toEqual([]);
    expect(times.filter((t) => t > 9.6).length).toBeGreaterThan(240);
  });

  it('that was moved is read from where it is now', async () => {
    const files: Files = { '0.ts': ts(0), 'list.m3u8': list(['0.ts']) };
    const src = await host(files, 'https://y.test/w/list.m3u8').open();
    expect((await src.chunks(0, 5)).length).toBeGreaterThan(200);
  });

  it('goes on after an advert without sound, and may start with one', async () => {
    const files: Files = {
      'init.mp4': media('hls-fmp4/init.mp4'),
      'mute.mp4': media('dash/init-0.m4s'),
      'mute.m4s': media('dash/chunk-0-00001.m4s'),
    };
    for (const i of [0, 1]) files[`${i}.m4s`] = media(`hls-fmp4/seg00${i}.m4s`);
    const map = (name: string) => `#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI="${name}"`;
    files['list.m3u8'] = list(['0.m4s', 'mute.m4s', '1.m4s'], (i) =>
      map(i === 1 ? 'mute.mp4' : 'init.mp4'),
    );
    const times = (await (await host(files).open()).chunks(0, 14)).map((c) => c.ts);
    // From 5.9 s for 3.6 s there is the advert.
    expect(times.filter((t) => t > 6 && t < 9.4)).toEqual([]);
    expect(times.filter((t) => t > 9.6).length).toBeGreaterThan(140);

    files['list.m3u8'] = list(['mute.m4s', '0.m4s'], (i) => map(i ? 'init.mp4' : 'mute.mp4'));
    const [first] = await (await host(files).open()).chunks(0, 9);
    expect(first?.ts).toBeCloseTo(LONG[0] as number, 1);
  });

  it('of bare AAC is read, a part in another format apart', async () => {
    const files: Files = {};
    LONG.forEach((_, i) => {
      files[`${i}.aac`] = bare(ts(i), i > 2 ? 48000 : 44100);
    });
    files['list.m3u8'] = list(Object.keys(files), (i) => (i === 3 ? '#EXT-X-DISCONTINUITY' : ''));
    const src = await host(files).open();
    expect(src.codec).toMatchObject({ kind: 'aac', sampleRate: 44100 });
    const all = await src.chunks(0, 20);
    expect(all.length).toBeGreaterThan(800);
    const other = new Set(all.filter((c) => c.ts > 13.6).map((c) => c.codec));
    expect([...other]).toMatchObject([{ sampleRate: 48000 }]);
    expect(all.find((c) => c.ts < 13.4 && c.codec)).toBeUndefined();
  });
});

describe('a DASH stream', () => {
  const mpd = mediaText('dash/manifest.mpd');
  const files: Files = { 'init-1.m4s': media('dash/init-1.m4s') };
  for (let i = 1; i <= 5; i++) files[`chunk-1-0000${i}.m4s`] = media(`dash/chunk-1-0000${i}.m4s`);

  it('of two periods is read to the end, each by its own clock', async () => {
    const [period = ''] = /<Period[\s\S]*<\/Period>/.exec(mpd) ?? [];
    const two = mpd
      .replace('PT20.0S', 'PT40.0S')
      .replace(period, `${period}${period.replace('start="PT0.0S"', 'start="PT20.0S"')}`);
    await same({ ...files, 'list.mpd': two }, 0, 'list.mpd');
    await same({ ...files, 'list.mpd': two }, 20, 'list.mpd');
  });

  it('may begin part of the way into its media', async () => {
    // With the second segment, 176437 / 44100 s in.
    const cut = `<MPD type="static" mediaPresentationDuration="PT16S"><Period>
      <AdaptationSet contentType="audio"><Representation id="1" codecs="mp4a.40.2">
      <SegmentTemplate timescale="44100" presentationTimeOffset="176437" startNumber="2"
        initialization="init-1.m4s" media="chunk-1-$Number%05d$.m4s"><SegmentTimeline>
      <S t="176437" d="177152" r="-1"/></SegmentTimeline></SegmentTemplate>
      </Representation></AdaptationSet></Period></MPD>`;
    await same({ ...files, 'list.mpd': cut }, -176437 / 44100, 'list.mpd', 5);
  });

  it('under DRM is not started on, whatever goes before it', async () => {
    const [period = ''] = /<Period[\s\S]*<\/Period>/.exec(mpd) ?? [];
    const locked = period.replace(/<Representation /g, '<ContentProtection/>$&');
    const { open } = host({ ...files, 'list.mpd': mpd.replace(period, period + locked) });
    await expect(open('list.mpd')).rejects.toMatchObject({ code: 'unsupported_codec' });
  });

  it('that is live is not started on', async () => {
    const live = mpd.replace('type="static"', 'type="dynamic"');
    await expect(host({ 'list.mpd': live }).open('list.mpd')).rejects.toThrow('live DASH');
  });
});
