/**
 * Which stretch of audio to transcribe next.
 *
 * Two tiers share the work. The live tier keeps a lead ahead of the playhead with a
 * small model and short windows, so a viewer who just turned captions on sees a line
 * within seconds and keeps seeing them. The quality tier re-does everything with a
 * larger model in longer windows, nearest the playhead first, then from the start of
 * the file, and its cues replace the live ones as they land. A seek moves both.
 *
 * A window is asked for by length and cut by ear: `phrase` ends it in a pause, so no
 * word is split over two windows, and the next one starts where it was cut.
 */
export type Span = [number, number];

/** A gap shorter than this is where two windows meet, not work. */
export const SEAM = 0.5;

/** A sorted set of disjoint spans. Spans less than `seam` apart are one. */
export class Intervals {
  spans: Span[] = [];

  constructor(private readonly seam = 1e-6) {}

  add(a: number, b: number): void {
    if (b <= a) return;
    const out: Span[] = [];
    let s: Span = [a, b];
    for (const [x, y] of this.spans) {
      if (y < s[0] - this.seam) out.push([x, y]);
      else if (x > s[1] + this.seam) out.push([x, y]);
      else s = [Math.min(x, s[0]), Math.max(y, s[1])];
    }
    out.push(s);
    out.sort((p, q) => p[0] - q[0]);
    this.spans = out;
  }

  remove(a: number, b: number): void {
    const left = this.spans.flatMap(([x, y]): Span[] => [
      [x, Math.min(y, a)],
      [Math.max(x, b), y],
    ]);
    this.spans = left.filter(([x, y]) => y > x);
  }

  has(a: number, b: number): boolean {
    return this.spans.some(([x, y]) => x <= a + 1e-6 && y >= b - 1e-6);
  }

  /** The end of the span containing `t`, or `t` when none does. */
  until(t: number): number {
    for (const [x, y] of this.spans) if (x <= t + this.seam && y > t) return y;
    return t;
  }

  /** Where the stretch before `t` that nothing covers starts. */
  since(t: number): number {
    let from = 0;
    for (const [x, y] of this.spans) if (x < t) from = Math.min(t, y);
    return from;
  }

  /** The gaps inside `[a, b)`. */
  gaps(a: number, b: number): Span[] {
    const out: Span[] = [];
    let p = a;
    for (const [x, y] of this.spans) {
      if (y <= p) continue;
      if (x >= b) break;
      if (x > p) out.push([p, Math.min(x, b)]);
      p = Math.max(p, y);
    }
    if (p < b) out.push([p, b]);
    return out;
  }

  total(): number {
    let n = 0;
    for (const [x, y] of this.spans) n += y - x;
    return n;
  }
}

export interface Window {
  t0: number;
  t1: number;
  /** Nothing said before this is wanted: the playhead, when the window starts ahead of it. */
  at?: number;
  /** What comes after it is covered, or there is nothing after it. */
  last?: boolean;
}

export interface WindowPlan {
  /** Seconds of audio a window asks for. It is cut in a pause inside them. */
  size: number;
  /** How far ahead of the playhead to go. */
  lead: number;
}

/** No lead limit: the live tier works ahead as fast as it can, to the end of the file. */
export const LIVE: WindowPlan = { size: 15, lead: Number.POSITIVE_INFINITY };
export const QUALITY: WindowPlan = LIVE;

/** The least a window is cut to where a player loads only just ahead of the viewer, in seconds. */
export const NEAR = 3;
/** What is left of that lead to write it in. */
const WRITE = 2;

/**
 * How long a window may be where the player has loaded `lead` seconds ahead. One that waits
 * for more than that is written after its words were said.
 */
export const within = (lead: number): number => Math.max(NEAR, Math.min(LIVE.size, lead - WRITE));
/** To load a piece of a broadcast and to write it, in seconds: so early it has to be begun. */
export const EARLY = 6;
/** A sentence of a broadcast is written again and again for so many seconds, until a pause. */
export const ROLL = 8;
/** So many seconds more of it are worth writing it again. */
export const STEP = 1;

/**
 * Where a window of a broadcast from `t0` on ends, with the player loaded up to `edge`. It comes no
 * faster than it is played: more of it is waited for only where the viewer, at `t`, is far enough
 * from it.
 */
export const soFar = (t0: number, t: number, edge: number, least = NEAR): number =>
  Math.max(t0 + least, edge + Math.max(0, t0 - t - EARLY));
/** The least a first line is cut to, in seconds. A word alone gives the model little to go on. */
export const LEAST = 1.5;
/** A window at the playhead is read from this far before it: a viewer lands in the middle of a line. */
export const BACK = 2;
/** The bigger model is fetched and started once the live tier is this far ahead. */
export const POOL_LEAD = 30;
/** A live window this far from where the viewer seeked to is not worth finishing. */
export const FAR = 30;
const work = ([a, b]: Span) => b - a >= SEAM;

/** Whether every window of a file this long has been done, or of a part of it. */
export function finished(done: Intervals, to: number, from = 0): boolean {
  return !done.gaps(from, to).some(work);
}

/**
 * The next window of a tier: the first gap at or after the playhead, within the lead,
 * and with `behind` the first in the file after that. One in what goes `first` before any.
 */
export function nextWindow(
  playhead: number,
  done: Intervals,
  duration: number,
  plan: WindowPlan,
  behind = false,
  first: readonly Span[] = [],
): Window | null {
  const end = duration || Number.POSITIVE_INFINITY;
  // One that starts within the lead is whole: it is cut in a pause, not where the lead ends.
  const near = (gap: Span) => work(gap) && gap[0] < playhead + plan.lead;
  // The second time with the playhead's own: it may cut that into two that are no work.
  const gap =
    first.flatMap(([a, b]) => done.gaps(a, b)).find(work) ??
    done.gaps(playhead, end).find(near) ??
    (behind ? done.gaps(0, end).find(near) : undefined);
  if (!gap) return null;
  const t0 = gap[0] === playhead ? Math.max(done.since(playhead), playhead - BACK) : gap[0];
  const full = gap[0] + plan.size;
  const t1 = gap[1] - full < SEAM ? gap[1] : full;
  return {
    t0,
    t1,
    ...(t0 < gap[0] ? { at: gap[0] } : {}),
    ...(t1 === gap[1] ? { last: true } : {}),
  };
}

/**
 * Where to cut `len` seconds of audio, from where the voice detector heard speech in it.
 * What comes before the first word is left out. All that is said is taken when it ends in
 * the window, or when this is the `last` one of a gap. When it runs on past the end the cut
 * is in the last pause of the second half: the model reads a full window better than a
 * short one. With `soon` it is in the first pause that many seconds in.
 *
 * `paused` is false when there is no such pause, and `to` is then the end. An empty phrase
 * (`to` is `from`) says to start again there: the window opened in silence, and one that
 * starts at the first word holds more. Null when nobody speaks from `at` on.
 */
export function phrase(
  spans: readonly Span[],
  len: number,
  { at = 0, soon, last = false }: { at?: number; soon?: number; last?: boolean } = {},
): { from: number; to: number; paused: boolean } | null {
  const said = spans.filter(([, b]) => b > at + 0.1);
  const first = said[0];
  if (!first) return null;
  const from = Math.max(0, first[0] - LEAD_IN);
  const end = (said[said.length - 1] as Span)[1];
  // At the window's edge the next word may be a moment away: only a real pause counts.
  const ends = last || len - end >= TAIL;
  let to = ends ? Math.min(len, end + TAIL) : undefined;
  if (soon !== undefined || !ends) {
    const least = soon ?? (len - from) / 2;
    for (let i = 0; i + 1 < said.length; i++) {
      const a = (said[i] as Span)[1];
      if (a - from < least) continue;
      to = Math.min(a + TAIL, (a + (said[i + 1] as Span)[0]) / 2);
      if (soon !== undefined) break;
    }
  }
  if (!ends && from - at > 1 && (soon === undefined || to === undefined))
    return { from, to: from, paused: true };
  return { from, to: to ?? len, paused: to !== undefined };
}

/** Seconds of room before the first word, and after the last. */
const LEAD_IN = 0.2;
const TAIL = 0.3;

/** Thread count for the quality pool: none on a small machine, three at most. */
export function qualityWorkers(cores: number, memoryGb: number | undefined): number {
  if (memoryGb !== undefined && memoryGb < 4) return 0;
  return Math.max(0, Math.min(3, Math.floor((cores - 2) / 3)));
}

/**
 * Whether the bigger model may take the small one's place on a machine without a pool. Where
 * nobody says how much memory there is, a touch screen is taken for a phone: Safari gives
 * every iPhone four cores.
 */
export function takesTurns(memoryGb: number | undefined, touch: boolean): boolean {
  return memoryGb === undefined ? !touch : memoryGb >= 4;
}

/** The most milliseconds a second of sound may take a model that does all of the work alone. */
export const ALONE_MS = 300;
