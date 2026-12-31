/** Reads a film's sound in its order, and far ahead where nobody speaks yet. */
import { RATE } from '@subtitledb/subbot/server';
import type { Heard, Sound } from './sound.js';

/** So long a stretch is read at a time, in seconds, and so far ahead are they asked for. */
export const STRETCH = 15;
/** At the start of the film they are shorter: the first words are waited for. */
export const PART = 5;
const START = 15;
const DEEP = 45;
const SIDE = 6;
/** Where nobody speaks for long, a part is listened to every so many seconds. */
export const EVERY = 20;
/** Two places this near are one: times are sums of fractions. */
const SAME = 0.01;
const NEAR = 1;

/** Which of those is next: `at` may be a little before it. */
export const place = (at: number, until: number) =>
  until + Math.max(0, Math.ceil((at - until - NEAR) / EVERY)) * EVERY;

export class Ahead {
  /** In the film's order. Between two of them there may be some that was not asked for. */
  private parts: Array<{ at: number; to: number; got: Promise<Heard | null> }> = [];

  constructor(private readonly sound: Sound) {}

  private ask(at: number, size: number): void {
    const got = this.sound.read(at, size);
    got.catch(() => {});
    this.parts.push({ at, to: at + size, got });
    this.parts.sort((a, b) => a.at - b.at);
  }

  private on = (at: number) => this.parts.find((p) => p.at <= at + SAME && p.to > at + SAME);

  /** Has the stretches from `at` on under way, as far as `end`. */
  fetch(at: number, end: number): void {
    this.parts = this.parts.filter((p) => p.to > at + SAME);
    for (let from = at; from < end; ) {
      const is = this.on(from);
      if (!is) {
        const after = this.parts.find((p) => p.at > from)?.at ?? Number.POSITIVE_INFINITY;
        const size = Math.min(from < START - SAME ? PART : STRETCH, after - from);
        if (from + size > at + DEEP + SAME) break;
        this.ask(from, size);
      }
      from = this.on(from)?.to ?? end;
    }
  }

  /**
   * The same while nobody speaks: all of it as far as `until`, and from there on a short part
   * every now and then.
   */
  skim(at: number, until: number, end: number): void {
    this.fetch(at, Math.min(until, end));
    let ahead = this.parts.reduce((n, p) => n + p.to - Math.max(p.at, at), 0);
    for (let from = place(at, until); from < end; from += EVERY) {
      if (this.on(from)) continue;
      ahead += PART;
      if (ahead > DEEP + SAME || this.parts.length >= SIDE) break;
      this.ask(from, PART);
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
      const part = this.on(to);
      const after = this.parts.find((p) => p.at > to + NEAR)?.at ?? Number.POSITIVE_INFINITY;
      const heard = await (part ? part.got : this.sound.read(to, Math.min(at + size, after) - to));
      // One that begins later than asked says so itself.
      if (!pieces.length && (!part || (heard && heard.at > to + SAME))) return heard;
      if (!heard) break;
      const from = Math.max(0, Math.round((to - heard.at) * RATE));
      const pcm = heard.pcm.subarray(from, from + Math.round((at + size - to) * RATE));
      last = heard.last && from + pcm.length >= heard.pcm.length;
      if (!part && !pcm.length) break;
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
