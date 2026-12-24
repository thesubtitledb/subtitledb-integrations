/**
 * Times one subtitle against another in a different language. Pure.
 *
 * Two files for one film are often made for different releases: one starts later, runs
 * at another frame rate, or was cut for adverts. Shown together, the second line then
 * comes up under the wrong words. The words cannot be compared, but the lines begin
 * when somebody starts talking, so the starts can.
 *
 * 1. For each frame rate ratio, every pair of starts within reach votes for the shift
 *    between them. The right shift gets a vote from most lines, a wrong one only from
 *    chance.
 * 2. The same vote again in stretches of the file, which finds the shifts that change
 *    part way through (a cut scene, an advert break).
 * 3. A second line that begins or ends close to a first line begins or ends with it, so
 *    the pair comes and goes together and nothing on screen jumps.
 */
import type { Cue } from '@subtitledb/core';

const REACH_MS = 90_000;
const BIN_MS = 100;
/** Starts this close are the same moment of speech. */
const NEAR_MS = 350;
/** Film, PAL and NTSC, as one file's clock over the other's. */
const RATES = [1, 25 / 23.976, 23.976 / 25, 25 / 24, 24 / 25, 24 / 23.976, 23.976 / 24];
/** Lines in one stretch of step 2. */
const STRETCH = 50;
/** Edges this close are made one edge. */
const SNAP_MS = 500;
/** Shifts no two files are really apart by, to see how often lines agree by chance. */
const CHANCE = [-11_300, -7_900, -4_700, 5_300, 8_300, 12_100];
/** How unlikely agreement by luck has to be, as a natural logarithm: a full match of 9 lines. */
const SURE = 17;
/** From this score the two files are of the same cut and the timing is believed. */
export const MATCHED = 0.2;

export interface Aligned {
  cues: Cue[];
  /**
   * How far the lines begin together: 0 is what two unrelated files do by chance, 1 is
   * every line. Files of one release score 0.5 and up, of different films under 0.1.
   */
  score: number;
}

/** `second` on `first`'s clock. Both sorted by start. Left as it was when nothing agrees. */
export function align(first: readonly Cue[], second: readonly Cue[]): Aligned {
  const a = first.map((c) => c.start);
  const b = second.map((c) => c.start);
  let best = second;
  let top = score(a, b);
  for (const rate of RATES) {
    const scaled = b.map((t) => t * rate);
    const shifts = stretches(a, scaled, vote(a, scaled));
    const got = score(
      a,
      scaled.map((t, i) => t + (shifts[i] as number)),
    );
    // A change has to earn it: chance can favour one slightly.
    if (got < MATCHED || got <= top + 0.05) continue;
    top = got;
    best = second.map((c, i) => ({
      ...c,
      start: Math.round(c.start * rate + (shifts[i] as number)),
      end: Math.round(c.end * rate + (shifts[i] as number)),
    }));
  }
  return { cues: best as Cue[], score: top };
}

/** Index of the first value at or after `t`. */
function from(a: readonly number[], t: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((a[mid] as number) < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The value of `a` nearest to `t`, less `t`. */
function gap(a: readonly number[], t: number): number {
  const i = from(a, t);
  const after = (a[i] ?? Number.POSITIVE_INFINITY) - t;
  const before = (a[i - 1] ?? Number.NEGATIVE_INFINITY) - t;
  return after < -before ? after : before;
}

const near = (a: readonly number[], t: number) => Math.abs(gap(a, t)) <= NEAR_MS;

/** The share of `b`, moved by `shift`, that falls on a start in `a`. */
function agree(a: readonly number[], b: readonly number[], shift: number): number {
  if (!a.length || !b.length) return 0;
  let n = 0;
  for (const t of b) if (near(a, t + shift)) n++;
  return n / b.length;
}

/**
 * agree(), less what chance gives, on a scale where 1 is still every line. 0 when so few
 * lines agree that one of the thousands of shifts tried would do as well by luck.
 */
function score(a: readonly number[], b: readonly number[]): number {
  const hit = agree(a, b, 0);
  const luck = CHANCE.reduce((n, d) => n + agree(a, b, d), 0) / CHANCE.length;
  if (hit <= luck) return 0;
  const p = Math.max(luck, 0.05);
  const part = (x: number, y: number) => (x > 0 ? x * Math.log(x / y) : 0);
  if (b.length * (part(hit, p) + part(1 - hit, 1 - p)) < SURE) return 0;
  return (hit - luck) / (1 - luck);
}

/** The shift that puts the most of `b` on starts in `a`, within reach of `around`. */
function vote(a: readonly number[], b: readonly number[], around = 0): number {
  const bins = new Int32Array((2 * REACH_MS) / BIN_MS + 1);
  for (const t of b) {
    const lo = t + around - REACH_MS;
    for (let i = from(a, lo); i < a.length && (a[i] as number) <= lo + 2 * REACH_MS; i++) {
      const k = Math.floor(((a[i] as number) - lo) / BIN_MS);
      bins[k] = (bins[k] as number) + 1;
    }
  }
  let top = 0;
  let peak = REACH_MS / BIN_MS;
  for (let k = 1; k < bins.length - 1; k++) {
    const v = (bins[k - 1] as number) + 2 * (bins[k] as number) + (bins[k + 1] as number);
    const closer = Math.abs(k * BIN_MS - REACH_MS) < Math.abs(peak * BIN_MS - REACH_MS);
    if (v > top || (v === top && closer)) {
      top = v;
      peak = k;
    }
  }
  const rough = around - REACH_MS + (peak + 0.5) * BIN_MS;
  const off = b
    .map((t) => gap(a, t + rough))
    .filter((d) => Math.abs(d) <= NEAR_MS)
    .sort((x, y) => x - y);
  return rough + (off[off.length >> 1] ?? 0);
}

/** One shift per line: `shift`, except where a stretch of the file clearly has its own. */
function stretches(a: readonly number[], b: readonly number[], shift: number): number[] {
  const out: number[] = new Array(b.length).fill(shift);
  let prev = shift;
  for (let i = 0; i < b.length; i += STRETCH) {
    // A short tail is judged with the stretch before it.
    const end = b.length - i < 2 * STRETCH ? b.length : i + STRETCH;
    const part = b.slice(i, end);
    const kept = agree(a, part, prev);
    let own = prev;
    if (kept < 0.6) {
      const got = vote(a, part, prev);
      const there = part.map((t) => t + got);
      if (agree(a, there, 0) >= Math.max(0.6, kept + 0.25) && score(a, there) > 0) own = got;
    }
    out.fill(own, i, end);
    if (own !== prev && i > 0) {
      // The change is somewhere in the two stretches around it: where most lines agree.
      const lo = i - STRETCH;
      let sum = 0;
      let most = 0;
      let cut = lo;
      for (let j = lo; j < end; j++) {
        const t = b[j] as number;
        sum += Number(near(a, t + prev)) - Number(near(a, t + own));
        if (sum > most) {
          most = sum;
          cut = j + 1;
        }
      }
      if (cut > i) out.fill(prev, i, cut);
      out.fill(own, cut, end);
    }
    prev = own;
    if (end === b.length) break;
  }
  return out;
}

/** `second` with the edges that nearly meet an edge of `first` made to meet it. */
export function together(first: readonly Cue[], second: readonly Cue[]): Cue[] {
  const starts = first.map((c) => c.start);
  const ends = first.map((c) => c.end).sort((x, y) => x - y);
  const sorted = [...second].sort((x, y) => x.start - y.start || x.end - y.end);
  const out: Cue[] = [];
  sorted.forEach((c, i) => {
    const ds = gap(starts, c.start);
    const de = gap(ends, c.end);
    let start = Math.abs(ds) <= SNAP_MS ? c.start + ds : c.start;
    let end = Math.abs(de) <= SNAP_MS ? c.end + de : c.end;
    // Two lines that followed each other still do, where the first has one long line.
    const before = sorted[i - 1];
    const after = sorted[i + 1];
    if (before && before.end <= c.start) start = Math.max(start, out[i - 1]?.end ?? start);
    if (after && c.end <= after.start) end = Math.min(end, after.start);
    out.push(end > start ? { ...c, start, end } : c);
  });
  return out;
}
