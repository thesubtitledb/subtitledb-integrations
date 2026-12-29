/**
 * A subtitle in another language, as far as it is translated: what is about to be said first.
 * More lines may come at any time, as they do while a video is transcribed.
 */
import type { Cue } from '@subtitledb/core';
import type { WorkerLike } from '@subtitledb/subbot';
import type { FromMt, ToMt } from './mt-worker.js';

export interface TranslationState {
  to: string;
  /** Bytes of the model; the same where there is nothing to download. */
  loaded: number;
  total: number;
  ready: boolean;
  /** Lines, of how many. */
  done: number;
  count: number;
  /** Why it ended. */
  error: string | null;
}

/** Lines given to the model at once: few at first, so that something is there soon. */
const FIRST = 4;
const MOST = 16;
/** A line that ended so many ms ago may still be on screen. */
const JUST = 1000;

export class Translated {
  readonly state: TranslationState;
  private readonly known = new Map<string, string>();
  private cues: Cue[] = [];
  private drawn: Cue[] = [];
  private worker: WorkerLike | null = null;
  private asked: string[] | null = null;
  private size = FIRST;
  private id = 0;

  constructor(
    to: string,
    private readonly spawn: () => WorkerLike,
    /** Where the viewer is, in ms on the lines' own clock. */
    private readonly at: () => number,
    private readonly changed: () => void,
  ) {
    this.state = { to, loaded: 0, total: 0, ready: false, done: 0, count: 0, error: null };
  }

  /** It is known which language it is from. */
  start(from: string): void {
    if (this.worker || this.state.error) return;
    const w = this.spawn();
    this.worker = w;
    w.onmessage = (e) => this.heard(e.data as FromMt);
    w.onerror = () => this.heard({ error: 'ai.err' });
    w.postMessage({ init: { from, to: this.state.to } } satisfies ToMt);
  }

  feed(cues: Cue[]): void {
    this.cues = cues;
    this.count();
    this.next();
  }

  /** What there is, or null before the first of it. A line that was changed stays as it was. */
  lines(): Cue[] | null {
    if (!this.known.size) return null;
    const old = this.drawn;
    let i = 0;
    this.drawn = this.cues.flatMap((c) => {
      const text = this.known.get(c.text);
      if (text !== undefined) return text ? [{ ...c, text }] : [];
      while (old[i] && (old[i] as Cue).end <= c.start) i++;
      const was = old[i];
      return was && was.start < c.end ? [{ ...c, text: was.text }] : [];
    });
    return this.drawn;
  }

  stop(): void {
    this.worker?.terminate();
    this.worker = null;
    this.asked = null;
  }

  private count(): void {
    this.state.count = this.cues.length;
    this.state.done = this.cues.filter((c) => this.known.has(c.text)).length;
  }

  private heard(m: FromMt): void {
    if (!this.worker) return;
    if ('error' in m) {
      this.stop();
      this.state.error = m.error;
    } else if ('ready' in m) {
      this.state.ready = true;
      this.next();
    } else if ('loaded' in m) {
      this.state.loaded = m.loaded;
      this.state.total = m.total;
      // It is looked at twice a second anyway.
      return;
    } else {
      this.asked?.forEach((text, i) => {
        this.known.set(text, m.out[i] ?? '');
      });
      this.asked = null;
      this.lines();
      this.count();
      this.next();
    }
    this.changed();
  }

  private next(): void {
    if (!this.worker || !this.state.ready || this.asked) return;
    const now = this.at() - JUST;
    const want = (c: Cue) => !this.known.has(c.text);
    const later = this.cues.filter((c) => c.end >= now && want(c));
    const rest = later.length < this.size ? this.cues.filter((c) => c.end < now && want(c)) : [];
    const lines = [...new Set([...later, ...rest].map((c) => c.text))].slice(0, this.size);
    if (!lines.length) return;
    this.asked = lines;
    this.size = Math.min(MOST, this.size * 2);
    this.worker.postMessage({ id: ++this.id, lines } satisfies ToMt);
  }
}
