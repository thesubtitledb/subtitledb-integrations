import { describe, expect, it } from 'vitest';
import type { AudioCodec } from '../src/audio/codec.js';
import { joined, runs } from '../src/audio/decode.js';
import { quietestAt } from '../src/audio/pcm.js';
import { downmix, RATE, resample, toFloat32, toInt16 } from '../src/audio/resample.js';

const fill = (n: number, v: number) => new Int16Array(n).fill(v);

describe('quietestAt', () => {
  it('finds the silence inside a loud stretch', () => {
    const pcm = fill(3 * RATE, 8000);
    pcm.fill(0, Math.round(1.4 * RATE), Math.round(1.6 * RATE));
    const t = quietestAt(pcm, 0.5, 2.5);
    expect(t).toBeGreaterThan(1.4);
    expect(t).toBeLessThan(1.6);
  });

  it('answers the end of a span too short to judge', () => {
    expect(quietestAt(fill(RATE, 1), 0.5, 0.55)).toBe(0.55);
  });
});

describe('a window with something missing', () => {
  it('is decoded in runs, each put where its times say', () => {
    const other = { kind: 'aac', codec: 'mp4a.40.2', sampleRate: 44100, channels: 1 } as AudioCodec;
    const frame = (ts: number, codec?: AudioCodec) => ({ ts, dur: 0.02, data: fill8, codec });
    const fill8 = new Uint8Array(1);
    const cut = runs([frame(0), frame(0.02), frame(3), frame(3.02), frame(3.04, other)]);
    expect(cut.map((r) => r.map((c) => c.ts))).toEqual([[0, 0.02], [3, 3.02], [3.04]]);
    // In an MP4 the frame before a hole is as long as that; and a part may end before its media.
    const back = runs([{ ...frame(0), dur: 3 }, frame(3), frame(3.02), frame(1)]);
    expect(back.map((r) => r.map((c) => c.ts))).toEqual([[0], [3, 3.02], [1]]);

    const none = { t0: 0, pcm: fill(0, 0) };
    const parts = [none, { t0: 1, pcm: fill(RATE, 5) }, { t0: 3, pcm: fill(RATE, 7) }];
    const { t0, pcm } = joined(parts, 0);
    expect([t0, pcm.length / RATE]).toEqual([1, 3]);
    expect([0.5, 1.5, 2.5].map((s) => pcm[s * RATE])).toEqual([5, 0, 7]);
    expect(joined([none], 9).t0).toBe(9);
  });
});

describe('resample', () => {
  const tone = (rate: number, hz: number, secs: number) => {
    const out = new Float32Array(rate * secs);
    for (let i = 0; i < out.length; i++) out[i] = 0.5 * Math.sin((2 * Math.PI * hz * i) / rate);
    return out;
  };
  const rms = (a: Float32Array) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / a.length);

  it('keeps a 1 kHz tone and removes a 10 kHz one going 48k to 16k', () => {
    const low = resample(tone(48000, 1000, 1), 48000, RATE);
    expect(low.length).toBe(RATE);
    expect(rms(low)).toBeGreaterThan(0.3);
    const high = resample(tone(48000, 10000, 1), 48000, RATE);
    expect(rms(high)).toBeLessThan(0.05);
  });

  it('handles 44.1k and leaves 16k alone', () => {
    const a = resample(tone(44100, 440, 1), 44100, RATE);
    expect(a.length).toBe(RATE);
    expect(rms(a)).toBeGreaterThan(0.3);
    const same = tone(RATE, 440, 1);
    expect(resample(same, RATE, RATE)).toBe(same);
  });

  it('hears the centre of a film above its other channels', () => {
    const six = [6, 0, 3, 9, 9, 9].map((v) => new Float32Array([v]));
    expect(downmix(six, 2)[0]).toBeCloseTo(0.5 + 0 + 2.5);
    expect(downmix(six)[0]).toBeCloseTo(6);
    expect(downmix(six.slice(0, 3), 2)[0]).toBeCloseTo(3);
  });

  it('makes a quiet window loud for the model', () => {
    const quiet = new Int16Array([1500, -3000]);
    expect(Array.from(toFloat32(quiet, true))).toEqual([0.5, -1]);
    expect(toFloat32(quiet)[1]).toBeCloseTo(-0.092, 3);
    expect(Array.from(toFloat32(new Int16Array(2), true))).toEqual([0, 0]);
  });

  it('downmixes by averaging and rounds trips int16', () => {
    const m = downmix([new Float32Array([1, 0]), new Float32Array([0, 1])]);
    expect(Array.from(m)).toEqual([0.5, 0.5]);
    const i = toInt16(new Float32Array([0.5, -0.5, 2]));
    expect(Array.from(i)).toEqual([16384, -16384, 32767]);
    expect(toFloat32(i)[0]).toBeCloseTo(0.5, 3);
  });
});
