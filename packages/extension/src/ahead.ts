/** Reads a film's sound in its order, and far ahead where nobody speaks yet. */
import { RATE } from '@subtitledb/subbot/server';
import type { Heard, Sound } from './sound.js';

/** So long a stretch is read at a time, in seconds, and so many side by side. */
export const STRETCH = 15;
const SIDE = 3;
/** Two places this near are one: times are sums of fractions. */
const SAME = 0.01;

export class Ahead {
  private parts: Array<{ at: number; to: number; got: Promise<Heard | null> }> = [];

  constructor(private readonly sound: Sound) {}

  /** Has the stretches from `at` on under way, as far as `end`. */
  fetch(at: number, end: number): void {
    this.parts = this.parts.filter((p) => p.to > at + SAME);
    let from = this.parts.at(-1)?.to ?? at;
    for (; this.parts.length < SIDE && from < end; from += STRETCH) {
      const got = this.sound.read(from, STRETCH);
      got.catch(() => {});
      this.parts.push({ at: from, to: from + STRETCH, got });
    }
  }

  /**
   * As a `Sound` does, with what was fetched already first. Where a stretch ends after `least`
   * seconds or more it does not wait for the next one.
   */
  async read(at: number, size: number, least = size): Promise<Heard | null> {
    const pieces: Int16Array[] = [];
    let to = at;
    let last = false;
    while (!last && to < at + (pieces.length ? least : size) - SAME) {
      const part = this.parts.find((p) => p.at <= to + SAME && p.to > to + SAME);
      const heard = await (part ? part.got : this.sound.read(to, at + size - to));
      if (!part && !pieces.length) return heard;
      if (!heard) break;
      const from = Math.max(0, Math.round((to - heard.at) * RATE));
      const pcm = heard.pcm.subarray(from, from + Math.round((at + size - to) * RATE));
      last = heard.last && from + pcm.length >= heard.pcm.length;
      pieces.push(pcm);
      to += pcm.length / RATE;
      // It came a little short: what is after it is read by itself.
      if (part && from + pcm.length >= heard.pcm.length && to < part.to - SAME)
        this.parts = this.parts.filter((p) => p !== part);
    }
    const pcm = new Int16Array(pieces.reduce((n, p) => n + p.length, 0));
    let n = 0;
    for (const p of pieces) {
      pcm.set(p, n);
      n += p.length;
    }
    return pcm.length ? { at, pcm, last } : null;
  }
}
