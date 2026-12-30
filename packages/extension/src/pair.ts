/**
 * How well a second subtitle goes with the first one, once it was put in time with that. What is
 * left is a drift of less than a second or so: another edit of the film, or a frame rate that is
 * not quite the one it was taken for.
 */
import type { Cue } from '@subtitledb/core';
import { gap } from './cues.js';

/** A stretch of the film that is looked at by itself, and how far to the next, in milliseconds. */
const WINDOW = 300_000;
const STEP = 150_000;
/** Lines in it before it tells anything. */
const LINES = 12;
/** The most that is put right here. More is for the one that put it in time. */
const REACH = 1500;
const BY = 50;
/** Two lines that begin this close begin together. */
const MEETS = 150;
/** So many of the lines begin with one of the first, or there is no telling. */
const SHARE = 0.4;
/** So many more of them do once moved, or it is left as it is. */
const GAIN = 0.1;

/** How a file is ranked: under 1 it is as sure as that where it belongs, from 1 on it is known. */
export const KNOWN = 1;
/** With so many of its lines beginning with the first one's no other file is tried. */
export const CLOSE = KNOWN + 0.6;

const startsOf = (cues: readonly Cue[]) => cues.map((c) => c.start).sort((a, b) => a - b);

/** The part of the lines of `second` that begin when one of `first` does. */
export function meeting(first: readonly Cue[], second: readonly Cue[]): number {
  if (!second.length) return 0;
  const starts = startsOf(first);
  return second.filter((c) => Math.abs(gap(starts, c.start)) <= MEETS).length / second.length;
}

/** `second` without the drift that is left between it and `first`. */
export function tighten(first: readonly Cue[], second: readonly Cue[]): Cue[] {
  const starts = startsOf(first);
  const own = startsOf(second);
  const last = own.at(-1) ?? 0;
  /** What to add to a line, in the middle of each stretch that tells. */
  const known: { at: number; by: number }[] = [];
  for (let from = 0; from <= last; from += STEP) {
    const lines = own.filter((t) => t >= from && t < from + WINDOW);
    if (lines.length < LINES) continue;
    const met = (by: number) => lines.filter((t) => Math.abs(gap(starts, t + by)) <= MEETS).length;
    const still = met(0);
    let best = { by: 0, n: still };
    for (let by = -REACH; by <= REACH; by += BY) {
      const n = met(by);
      if (n > best.n || (n === best.n && Math.abs(by) < Math.abs(best.by))) best = { by, n };
    }
    if (best.n < SHARE * lines.length) continue;
    const by = best.n >= still + GAIN * lines.length ? middle(starts, lines, best.by) : 0;
    known.push({ at: from + WINDOW / 2, by });
  }
  if (!known.some((k) => k.by)) return [...second];
  return second.map((c) => {
    const by = Math.round(between(known, c.start));
    return { ...c, start: Math.max(0, c.start + by), end: Math.max(0, c.end + by) };
  });
}

/** Where the lines that meet do so in the middle. */
function middle(starts: readonly number[], lines: readonly number[], by: number): number {
  const off = lines
    .map((t) => gap(starts, t + by))
    .filter((d) => Math.abs(d) <= MEETS)
    .sort((a, b) => a - b);
  return by + (off[off.length >> 1] ?? 0);
}

function between(known: readonly { at: number; by: number }[], t: number): number {
  const i = known.findIndex((k) => k.at > t);
  const after = known[i];
  const before = i < 0 ? known.at(-1) : known[i - 1];
  if (!before || !after) return (before ?? after)?.by ?? 0;
  return before.by + ((after.by - before.by) * (t - before.at)) / (after.at - before.at);
}
