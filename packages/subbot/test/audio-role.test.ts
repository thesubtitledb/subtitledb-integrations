import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Answer, FromAudio } from '../src/asr/protocol.js';
import { AudioRole } from '../src/audio/audio-role.js';
import { settle, steppedClock } from './clock.js';
import { media } from './fixtures.js';

afterEach(() => vi.unstubAllGlobals());

/** A tone, and a decoder that makes the 1024 samples of it that a frame stands for. */
const tone = (t: number) => Math.sin(2 * Math.PI * 101.7 * t) / 2;
let frames: number[] = [];
class Decoder {
  static isConfigSupported = async () => ({ supported: true });
  state = 'unconfigured';
  constructor(private readonly to: { output: (d: unknown) => void }) {}
  configure() {
    this.state = 'configured';
  }
  decode(chunk: { timestamp: number }) {
    // Not when the file says: that can be rounded to a millisecond.
    const from = frames[0] ?? chunk.timestamp / 1e6;
    const n = Math.round((chunk.timestamp / 1e6 - from) * (44100 / 1024));
    const t0 = from + (n * 1024) / 44100;
    frames.push(t0);
    this.to.output({
      format: 'f32-planar',
      sampleRate: 44100,
      numberOfFrames: 1024,
      numberOfChannels: 1,
      timestamp: chunk.timestamp,
      allocationSize: () => 4096,
      copyTo: (to: Float32Array) =>
        to.forEach((_, i) => {
          to[i] = tone(t0 + i / 44100);
        }),
      close: () => {},
    });
  }
  flush = async () => {};
}

describe('AudioRole', () => {
  beforeEach(() => {
    frames = [];
    vi.stubGlobal('AudioDecoder', Decoder);
    vi.stubGlobal(
      'EncodedAudioChunk',
      class {
        timestamp: number;
        constructor(init: { timestamp: number }) {
          this.timestamp = init.timestamp;
        }
      },
    );
  });

  it('gives up a window nobody waits for any more, and goes on with the next', async () => {
    const said: FromAudio[] = [];
    const role = new AudioRole((m) => said.push(m));
    const blob = new Blob([media('sintel.mp4').slice()]);
    await role.handle({ type: 'init', role: 'audio', source: { kind: 'blob', blob } });
    expect(said[0]).toMatchObject({ type: 'opened', container: 'mp4' });
    const both = [
      role.handle({ type: 'read', id: 1, t0: 0, t1: 5 }),
      role.handle({ type: 'read', id: 2, t0: 10, t1: 15 }),
    ];
    await role.handle({ type: 'cancel', id: 1 });
    await Promise.all(both);
    expect(said.slice(1).map((m) => [m.type, 'id' in m && m.id])).toEqual([
      ['error', 1],
      ['pcm', 2],
    ]);
    const pcm = said[2] as Extract<FromAudio, { type: 'pcm' }>;
    expect(pcm.t0).toBeCloseTo(10, 1);
    expect(pcm.pcm.length / 16000).toBeCloseTo(5, 0);
  });

  it.each(['sintel.mp4', 'sintel-aac.mkv'])(
    'decodes what windows share once, and joins its pieces without a seam: %s',
    async (name) => {
      const said: FromAudio[] = [];
      const role = new AudioRole((m) => said.push(m));
      const blob = new Blob([media(name).slice()]);
      await role.handle({ type: 'init', role: 'audio', source: { kind: 'blob', blob } });
      // Two at once from the same place, one that goes on from the middle of them, and one before.
      await Promise.all([
        role.handle({ type: 'read', id: 1, t0: 2.3, t1: 9.3 }),
        role.handle({ type: 'read', id: 2, t0: 2.3, t1: 17.3 }),
      ]);
      await role.handle({ type: 'read', id: 3, t0: 11.7, t1: 19 });
      const once = frames.length * (1024 / 44100);
      expect(once).toBeLessThan((19 - 2.3) * 1.15);
      await role.handle({ type: 'read', id: 4, t0: 0, t1: 3 });
      for (const [i, t0, t1] of [
        [1, 2.3, 9.3],
        [2, 2.3, 17.3],
        [3, 11.7, 19],
        [4, 0, 3],
      ] as const) {
        const m = said[i] as Extract<FromAudio, { type: 'pcm' }>;
        expect(m).toMatchObject({ type: 'pcm', id: i, t0 });
        expect(m.pcm.length).toBe(Math.round((t1 - t0) * 16000));
        // The sound starts a moment into this file.
        const from = i === 4 ? 2000 : 1;
        const at = (k: number) => (m.pcm[k] as number) / 32768;
        // A millisecond off is the rounding in the file. A jump is a seam.
        const wrong = (_: number, k: number) =>
          k >= from &&
          (Math.abs(at(k) - tone(t0 + k / 16000)) > 0.33 || Math.abs(at(k) - at(k - 1)) > 0.022);
        expect(m.pcm.findIndex(wrong)).toBe(-1);
      }
    },
  );

  it('answers with all of a window, however far others have read on meanwhile', async () => {
    const said: FromAudio[] = [];
    const role = new AudioRole((m) => said.push(m));
    const codec = { kind: 'aac', codec: 'mp4a.40.2', sampleRate: 44100, channels: 1 };
    const dur = 1024 / 44100;
    let come = () => {};
    const slow = new Promise<void>((resolve) => {
      come = resolve;
    });
    const chunks = async (a: number, b: number) => {
      if (b < 17 && b > 16) await slow;
      const from = Math.floor(a / dur);
      const n = Math.ceil(b / dur) - from;
      return Array.from({ length: n }, (_, i) => ({ ts: (from + i) * dur, dur, codec }));
    };
    Object.assign(role, { source: { duration: 200, codec, chunks } });
    const read = (t0: number, t1: number) => role.handle({ type: 'read', id: t0, t0, t1 });
    await read(0, 15);
    // It begins in what is there. By the time the rest of it comes a minute more has been read.
    const late = read(14, 16);
    for (const t of [15, 30, 45, 60]) await read(t, t + 15);
    come();
    await late;
    const pcm = said.at(-1) as Extract<FromAudio, { type: 'pcm' }>;
    expect(pcm).toMatchObject({ type: 'pcm', id: 14, t0: 14 });
    expect(pcm.pcm.length).toBe(2 * 16000);
    // One longer than what is kept is all there too.
    await read(100, 190);
    const long = said.at(-1) as Extract<FromAudio, { type: 'pcm' }>;
    expect(long).toMatchObject({ type: 'pcm', id: 100, t0: 100 });
    expect(long.pcm.length).toBe(90 * 16000);
  });

  // Asked for 30 s from the first number on. Then the packets there are, and what is read.
  it.each([
    ['all of a segment', 0, [[0, 45]], [0, 46]],
    ['no more than a minute after it, wherever the last packet is', 0, [[0, 40], [600]], [0, 90]],
    ['no more than a minute before it', 4000, [[0], [4000, 4040]], [3940, 4041]],
    ['what there is, when that is all before', 200, [[0, 40]], [0, 41]],
    ['what there is, when that is all after', 200, [[400, 440], [900]], [400, 460]],
  ])('reads whole %s', async (_, t0, there, [from, to]) => {
    const said: FromAudio[] = [];
    const role = new AudioRole((m) => said.push(m));
    const codec = { kind: 'aac', codec: 'mp4a.40.2', sampleRate: 44100, channels: 1 };
    const dur = 1024 / 44100;
    const packets = there.flatMap(([a = 0, b = a]) =>
      Array.from({ length: Math.floor((b - a) / dur) + 1 }, (_, i) => ({
        ts: a + i * dur,
        dur,
        codec,
      })),
    );
    Object.assign(role, { source: { duration: 9000, codec, chunks: async () => packets } });
    await role.handle({ type: 'read', id: 1, t0, t1: t0 + 30, whole: true });
    const got = said.at(-1) as Extract<FromAudio, { type: 'pcm' }>;
    expect(got).toMatchObject({ type: 'pcm', id: 1, t0: from });
    expect(Math.abs(got.t0 + got.pcm.length / 16000 - (to as number))).toBeLessThan(1.1);
  });

  it('has the page make every request, when it is told to', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('asked by the worker')));
    const said: FromAudio[] = [];
    const asked: Array<[string, string]> = [];
    const role = new AudioRole((m) => {
      if (m.type !== 'fetch') return void said.push(m);
      const { hostname, pathname } = new URL(m.url);
      const name = pathname.slice(1);
      asked.push([hostname + pathname, m.what]);
      // The playlist has moved to another host, and what it names with it.
      const url = m.what === 'list' ? m.url.replace('x.test', 'y.test') : m.url;
      const answer: Answer = { status: 200, url, body: media(name).slice().buffer };
      if (name.endsWith('seg003.m4s'))
        void role.handle({ type: 'fetched', n: m.n, answer: null, message: 'it did not answer' });
      else void role.handle({ type: 'fetched', n: m.n, answer });
    });
    const source = { kind: 'hls' as const, url: 'https://x.test/hls-fmp4/index.m3u8' };
    await role.handle({ type: 'init', role: 'audio', source, ask: true });
    expect(said[0]).toMatchObject({ type: 'opened', container: 'hls' });
    expect(asked).toEqual([
      ['x.test/hls-fmp4/index.m3u8', 'list'],
      ['y.test/hls-fmp4/init.mp4', 'media'],
    ]);
    await role.handle({ type: 'read', id: 1, t0: 1, t1: 7 });
    expect(said[1]).toMatchObject({ type: 'pcm', id: 1 });
    await role.handle({ type: 'read', id: 2, t0: 13, t1: 14 });
    expect(said[2]).toMatchObject({ type: 'error', id: 2, message: 'it did not answer' });

    // On its own it is refused, by an error of the browser's that has no code.
    const alone: FromAudio[] = [];
    await new AudioRole((m) => alone.push(m)).handle({ type: 'init', role: 'audio', source });
    expect(alone).toMatchObject([{ type: 'error', code: 'audio_unreadable' }]);
  });

  it('asks itself for what the page may not have, and does not try that host again', async () => {
    const own: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      own.push(new URL(url).pathname.slice(1));
      return new Response(media(own.at(-1) ?? '').slice());
    });
    const by: string[] = [];
    const said: FromAudio[] = [];
    const role = new AudioRole((m) => {
      if (m.type !== 'fetch') return void said.push(m);
      const name = new URL(m.url).pathname.slice(1);
      by.push(name);
      const list = m.what === 'list';
      const refused = { status: 403, body: '' };
      const url = m.url.replace('x.test', 'y.test');
      const answer: Answer = list
        ? { status: 200, url, body: media(name).slice().buffer }
        : refused;
      void role.handle({ type: 'fetched', n: m.n, answer });
    });
    const source = { kind: 'hls' as const, url: 'https://x.test/hls-fmp4/index.m3u8' };
    await role.handle({ type: 'init', role: 'audio', source, ask: 'first' });
    expect(said[0]).toMatchObject({ type: 'opened', container: 'hls' });
    await role.handle({ type: 'read', id: 1, t0: 1, t1: 7 });
    expect(said[1]).toMatchObject({ type: 'pcm', id: 1 });
    expect(by).toEqual(['hls-fmp4/index.m3u8', 'hls-fmp4/init.mp4']);
    expect(own[0]).toBe('hls-fmp4/init.mp4');
    expect(own.length).toBeGreaterThan(1);
  });
});

describe('AudioRole, on a connection that goes silent', () => {
  steppedClock();

  it('says that the film does not come', async () => {
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream()));
    const said: FromAudio[] = [];
    const source = { kind: 'url' as const, url: 'https://x.test/film.mp4' };
    await settle(
      new AudioRole((m) => said.push(m)).handle({ type: 'init', role: 'audio', source }),
    );
    const message = 'https://x.test/film.mp4 brought nothing for 60 seconds';
    expect(said).toEqual([{ type: 'error', id: undefined, code: 'audio_unreadable', message }]);
  });
});
