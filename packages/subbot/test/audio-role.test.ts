import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FromAudio } from '../src/asr/protocol.js';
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
  it('gives up a window nobody waits for any more, and goes on with the next', async () => {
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
    const said: FromAudio[] = [];
    const role = new AudioRole((m) => said.push(m));
    const blob = new Blob([media('sintel.mp4').slice()]);
    await role.handle({ type: 'init', role: 'audio', source: { kind: 'blob', blob } });
    expect(said[0]).toMatchObject({ type: 'opened', random: true });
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
});
