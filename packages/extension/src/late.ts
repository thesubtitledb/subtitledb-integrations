/**
 * The lines of a broadcast that are written after they were said, as its player may load only a
 * moment ahead. Each of them is seen for as long as it takes to read, once.
 */
import type { Cue } from '@subtitledb/core';

/** Milliseconds to read a character, and the least and the most for a line. */
const PER_CHAR = 55;
const LEAST = 1200;
const MOST = 4000;
/** What was said longer ago is of no use any more. */
const OLD = 10_000;
/** The most of them at once. */
const LINES = 2;
const KNOWN = 100;

export class Late {
  /** Where there were lines before, and until when those that were late are seen. */
  private known: Array<readonly [number, number]> = [];
  private until: Array<{ start: number; end: number; until: number }> = [];

  /** `cues` as they are to be drawn at `now`, in ms of the video. */
  draw(cues: Cue[], now: number): Cue[] {
    const near = cues.filter((c) => c.end > now - OLD);
    const meets = (c: Cue) => (x: { start: number; end: number }) =>
      x.start < c.end && x.end > c.start;
    const late = near.filter(
      (c) =>
        c.start < now &&
        c.end - now < read(c.text) &&
        !this.known.some(([start, end]) => meets(c)({ start, end })),
    );
    this.until = this.until.filter((u) => u.until > now && u.start < now);
    for (const c of late.slice(-LINES))
      this.until.push({ start: c.start, end: c.end, until: now + read(c.text) });
    // A line that is written again, by the larger model, may be gone in between.
    this.known = [
      ...this.known.filter(([, end]) => end > now - OLD),
      ...near.map((c) => [c.start, c.end] as const),
    ].slice(-KNOWN);
    if (!this.until.length) return cues;
    return cues.map((c) => {
      const u = this.until.find(meets(c));
      return u && u.until > c.end ? { ...c, end: Math.round(u.until) } : c;
    });
  }
}

const read = (text: string) => Math.min(MOST, Math.max(LEAST, text.length * PER_CHAR));
