import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Answer, FromAudio } from '../src/asr/protocol.js';
import { AudioRole } from '../src/audio/audio-role.js';
import { media } from './fixtures.js';

afterEach(() => vi.unstubAllGlobals());

/** A decoder that makes 1024 samples of silence of every frame. */
class Decoder {
  static isConfigSupported = async () => ({ supported: true });
  state = 'unconfigured';
  constructor(private readonly to: { output: (d: unknown) => void }) {}
  configure() {
    this.state = 'configured';
  }
  decode(chunk: { timestamp: number }) {
    this.to.output({
      format: 'f32-planar',
      sampleRate: 48000,
      numberOfFrames: 1024,
      numberOfChannels: 1,
      timestamp: chunk.timestamp,
      allocationSize: () => 4096,
      copyTo: () => {},
      close: () => {},
    });
  }
  flush = async () => {};
}

describe('AudioRole', () => {
  beforeEach(() => {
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
});
