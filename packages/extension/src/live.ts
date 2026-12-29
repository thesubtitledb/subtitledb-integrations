/**
 * Tells a broadcast from a film. Its player says that it has no end, or gives it a new length each
 * time there is more of it.
 */
import { INSIDE, videosOf } from './film.js';

interface Seen {
  src: string;
  /** Since when, in ms, and how long it was said to be last. */
  at: number;
  duration: number;
  /** Its length after the first time it grew. */
  first: { at: number; duration: number } | null;
  grows: boolean;
}

declare global {
  /** One for content.ts and ai.ts, which are two scripts. */
  var __tsdbLive: WeakMap<HTMLVideoElement, Seen> | undefined;
}

/** More seconds than any film: some players have a large number for a broadcast. */
const ENDLESS = 1e8;
/** A player that feeds the video itself may say so for a moment, until it knows the length. */
const SURE_MS = 1500;
/** So many seconds longer, in about as many seconds, is a broadcast. A film that loads is faster. */
const GROWN = 3;

function look(v: HTMLVideoElement): Seen {
  globalThis.__tsdbLive ??= new WeakMap();
  const now = performance.now();
  const { currentSrc: src, duration } = v;
  let s = globalThis.__tsdbLive.get(v);
  if (!s || s.src !== src || !(duration >= s.duration - 1)) {
    s = { src, at: now, duration, first: null, grows: false };
    globalThis.__tsdbLive.set(v, s);
  } else if (duration > s.duration) {
    s.duration = duration;
    if (duration >= ENDLESS) s.at = now;
    else {
      s.first ??= { at: now, duration };
      const by = duration - s.first.duration;
      const took = (now - s.first.at) / 1000;
      // What is there already comes at once.
      if (by >= 2 * took) s.first = { at: now, duration };
      else if (by >= GROWN && by > took / 2) s.grows = true;
    }
  }
  return s;
}

/** Notes how the lengths of the videos on the page change. */
export function watchLive(): void {
  for (const e of ['loadedmetadata', 'durationchange', INSIDE])
    document.addEventListener(e, (ev) => videosOf(ev).forEach(look), true);
}

/** A camera or a call has no end either. */
export const isCamera = (v: HTMLVideoElement): boolean => 'getTracks' in (v.srcObject ?? {});

export function isLive(v: HTMLVideoElement): boolean {
  if (isCamera(v) || v.ended) return false;
  const s = look(v);
  return s.grows || (v.duration >= ENDLESS && performance.now() - s.at >= SURE_MS);
}

/** In seconds, without an end for a broadcast. 0 while nobody knows. */
export const lengthOf = (v: HTMLVideoElement): number =>
  isLive(v) ? Number.POSITIVE_INFINITY : v.duration < ENDLESS ? v.duration : 0;

/** Two broadcasts are as long as one another. */
export const asLong = (a: number, b: number): boolean => a === b || Math.abs(a - b) < 0.5;
