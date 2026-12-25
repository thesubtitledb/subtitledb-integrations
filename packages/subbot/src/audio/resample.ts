/**
 * Decoded audio to what Whisper eats: one channel, 16 kHz, 16-bit.
 *
 * The resampler low-passes with a short windowed sinc before interpolating, because a bare
 * linear resample from 48 kHz folds everything above 8 kHz back into the band the model
 * listens to, and sibilants are up there.
 */
export const RATE = 16_000;

/**
 * One channel of them all: the average, or from five on mostly the centre. A film has its talk
 * there, and in the average the music and effects of the others drown it. A little of left and
 * right stays in, for a film with nothing in the centre. `centre` is its place among the first
 * three, which are the front ones. -1: not known.
 */
export function downmix(channels: Float32Array[], centre = -1): Float32Array {
  const first = channels[0];
  if (!first) return new Float32Array(0);
  if (channels.length === 1) return first;
  const film = channels.length > 4 && centre >= 0;
  const heard = film ? channels.slice(0, 3) : channels;
  const n = first.length;
  const out = new Float32Array(n);
  for (const [c, ch] of heard.entries()) {
    let k = 1 / channels.length;
    if (film) k = c === centre ? 5 / 6 : 1 / 12;
    for (let i = 0; i < n; i++) out[i] = (out[i] as number) + (ch[i] ?? 0) * k;
  }
  return out;
}

/** A Hann-windowed sinc low-pass at `cutoff` of the input rate, 33 taps. */
function lowpass(ratio: number): Float32Array {
  const N = 33;
  const fc = Math.min(0.5, 0.45 * ratio);
  const h = new Float32Array(N);
  let sum = 0;
  for (let i = 0; i < N; i++) {
    const x = i - (N - 1) / 2;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
    h[i] = sinc * w;
    sum += h[i] as number;
  }
  for (let i = 0; i < N; i++) h[i] = (h[i] as number) / sum;
  return h;
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
const filters = new Map<string, Float32Array[]>();

/**
 * The low-pass and the line between two of the samples it gives, as one filter for each
 * place between two input samples that an output falls on. 36 taps, the last ones zero.
 */
function filtersFor(inRate: number, outRate: number): Float32Array[] {
  const key = `${inRate}/${outRate}`;
  const held = filters.get(key);
  if (held) return held;
  const h = outRate < inRate ? lowpass(outRate / inRate) : new Float32Array([1]);
  const all = Array.from({ length: outRate / gcd(inRate, outRate) }, (_, i) => {
    const part = ((i * inRate) % outRate) / outRate;
    const f = new Float32Array(36);
    for (let k = 0; k <= h.length; k++) f[k] = (h[k] ?? 0) * (1 - part) + (h[k - 1] ?? 0) * part;
    return f;
  });
  filters.set(key, all);
  return all;
}

/** Resample mono float audio from `inRate` to `outRate`, from sample `from` on. */
export function resample(
  input: Float32Array,
  inRate: number,
  outRate: number,
  from = 0,
): Float32Array {
  if (from >= input.length) return new Float32Array(0);
  if (inRate === outRate) return from ? input.subarray(from) : input;
  const all = filtersFor(inRate, outRate);
  const half = outRate < inRate ? 16 : 0;
  const x = new Float32Array(input.length + 64);
  x.set(input, half);
  const n = Math.round(((input.length - from) * outRate) / inRate);
  const out = new Float32Array(Math.max(1, n));
  for (let i = 0, k = 0; i < out.length; i++) {
    const f = all[k] as Float32Array;
    if (++k === all.length) k = 0;
    let at = from + Math.floor((i * inRate) / outRate);
    // Four sums at a time: one alone waits for each addition before the next.
    let a = 0;
    let b = 0;
    let c = 0;
    let d = 0;
    for (let j = 0; j < 36; j += 4, at += 4) {
      a += (f[j] as number) * (x[at] as number);
      b += (f[j + 1] as number) * (x[at + 1] as number);
      c += (f[j + 2] as number) * (x[at + 2] as number);
      d += (f[j + 3] as number) * (x[at + 3] as number);
    }
    out[i] = a + b + c + d;
  }
  return out;
}

export function toInt16(f: Float32Array): Int16Array {
  const out = new Int16Array(f.length);
  for (let i = 0; i < f.length; i++) {
    const v = Math.max(-1, Math.min(1, f[i] as number));
    out[i] = Math.round(v < 0 ? v * 32768 : v * 32767);
  }
  return out;
}

/** Samples from -1 to 1. With `loud` the loudest is there: the model misses words that are quiet. */
export function toFloat32(i: Int16Array, loud = false): Float32Array {
  let full = 32768;
  if (loud) {
    full = 1;
    for (const v of i) full = Math.max(full, Math.abs(v));
  }
  const out = new Float32Array(i.length);
  for (let k = 0; k < i.length; k++) out[k] = (i[k] as number) / full;
  return out;
}
