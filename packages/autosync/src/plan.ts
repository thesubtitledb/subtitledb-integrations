/**
 * Which stretches of a film to listen to.
 *
 * Every second of sound costs the viewer bytes and a phone work, so each has to tell a lot.
 * Lines that start after a pause do: speech that starts there fits one shift and few others.
 * Talk without a pause fits anywhere.
 */
import type { Span } from './align.js';

/** The ends first: when both have the same shift there is no cut between them, and no wrong speed. */
const PLACES = [
  0.06, 0.94, 0.5, 0.28, 0.72, 0.17, 0.83, 0.39, 0.61, 0.11, 0.89, 0.33, 0.67, 0.22, 0.78, 0.44,
];

/** A pause that long before a line, and the start of the line can be heard. */
const PAUSE = 0.3;
const BIN = 0.5;
/** Shorter than this many stretches, it is a clip. */
export const CLIP = 20;

/** The lines of a film as sums over time, so that what a stretch can tell is a subtraction. */
export class Plan {
  /** Lines that start after a pause, and seconds with a line on, before each half second. */
  private readonly starts: Float64Array;
  private readonly shown: Float64Array;
  /** A clip of a few minutes is cut into stretches with no gaps between, to hear all of it. */
  private readonly step: number;
  private readonly end: number;

  constructor(
    lines: readonly Span[],
    duration: number,
    private readonly length: number,
  ) {
    this.step = duration < CLIP * length ? length / BIN : 1;
    // What comes after the last line is the credits.
    const last = Math.max(length, ...lines.slice(-20).map((l) => l[1]));
    this.end = Math.min(duration, last + length);
    // Not to the end of the film: a file can give any length as its own.
    const n = Math.ceil(this.end / BIN);
    this.starts = new Float64Array(n + 1);
    this.shown = new Float64Array(n + 1);
    const add = (sums: Float64Array, t: number, by: number) => {
      const i = Math.floor(t / BIN) + 1;
      if (i > 0 && i <= n) sums[i] = (sums[i] as number) + by;
    };
    let before = 0;
    for (const [a, b] of lines) {
      if (a - before >= PAUSE) add(this.starts, a, 1);
      for (let t = Math.max(a, before); t < b; t += BIN) add(this.shown, t, Math.min(BIN, b - t));
      before = Math.max(before, b);
    }
    for (const sums of [this.starts, this.shown])
      for (let i = 1; i <= n; i++) sums[i] = (sums[i] as number) + (sums[i - 1] as number);
  }

  /**
   * Where in `[from, to]` the stretch starts that tells most and was not listened to yet: its
   * lines that start after a pause, and some quiet beside them. Null when no line is left.
   */
  pick([from, to]: Span, taken: readonly Span[]): number | null {
    const { starts, shown, length, step } = this;
    const wide = length / BIN;
    // The best stretch, and the last of those right after it that tell as much.
    let best = -1;
    let same = -1;
    let most = 0;
    const last = Math.min(Math.floor(to / BIN), starts.length - 1) - wide;
    for (let i = Math.ceil(Math.max(0, from / BIN) / step) * step; i <= last; i += step) {
      const t = i * BIN;
      if (taken.some(([a, b]) => t < b && t + length > a)) continue;
      const share = ((shown[i + wide] as number) - (shown[i] as number)) / length;
      const v =
        (starts[i + wide] as number) -
        (starts[i + 1] as number) +
        4 * Math.min(share, Math.max(0, 1 - share));
      if (v > most + 1e-6) {
        most = v;
        best = i;
        same = i;
      } else if (v > most - 1e-6 && i === same + step) same = i;
    }
    // A line by itself is taken in the middle: it may be early as well as late.
    return best < 0 ? null : (best + Math.floor((same - best) / 2 / step) * step) * BIN;
  }

  /** The `n`th stretch of the film: near its place, where the lines tell most. */
  stretch(n: number, taken: readonly Span[]): number | null {
    const { end } = this;
    const place = PLACES[n % PLACES.length] as number;
    for (let reach = Math.max(2 * this.length, end / 12); ; reach *= 2) {
      const from = Math.max(0, place * end - reach);
      const to = Math.min(end, place * end + reach);
      const at = this.pick([from, to], taken);
      if (at !== null || (from === 0 && to === end)) return at;
    }
  }
}
