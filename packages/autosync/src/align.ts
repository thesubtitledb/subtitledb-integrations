/**
 * Where a subtitle file belongs on a film, from a few stretches of its sound.
 *
 * A stretch says, for every shift of the file, how well its lines fall on the speech heard
 * there. Ten seconds alone are right less than half of the time; a few such stretches that
 * agree leave little doubt. The stretches of a film share one shift, or change it where a scene
 * was cut or added, so they are read as one chain, at each speed a file can have. What comes
 * out is a probability and not a score: whoever asks can stop listening once it is high.
 */

/** Seconds, start and end. */
export type Span = [number, number];

/** A stretch of the film that was listened to, and where somebody speaks in it. */
export interface Heard {
  from: number;
  to: number;
  speech: Span[];
}

/** `film time = rate * file time + shift`, each shift in force from `from` on, in film time. */
export interface Placed {
  rate: number;
  parts: Array<{ from: number; shift: number }>;
  /** The chance that a line is right, to 0.3 s: the mean over those in the stretches. */
  sure: number;
  /** Stretches that say so by themselves. */
  agree: number;
  /** The chance that no shift at any speed is right: another film, or another cut of it. */
  strange: number;
  /** Where to listen next, the best window first. Empty when nothing is left open. */
  open: Span[];
}

/**
 * Where a time of the file is on the film: with the last shift that puts it past where that
 * shift begins. Null in a scene that this film does not have.
 */
export function place({ rate, parts }: Pick<Placed, 'rate' | 'parts'>, t: number): number | null {
  for (let k = parts.length - 1; k >= 0; k--) {
    const { from, shift } = parts[k] as Placed['parts'][number];
    const at = rate * t + shift;
    if (k === 0 || at >= from) return at < (parts[k + 1]?.from ?? Infinity) ? at : null;
  }
  return null;
}

/** Between two shifts that are looked at, in seconds. */
const STEP = 0.1;
/** How far a file is looked for, either way. */
const REACH = 300;
const HALF = REACH / STEP;
const SIZE = 2 * HALF + 1;
/** Shifts closer than this are the same one. */
const NEAR = 0.3;

/** What each sign counts. Fitted on 55 films and episodes, to make the right shift the likeliest. */
export const WEIGHTS = {
  /** A second of speech under a line, and a second of any line. */
  spoken: 2.11,
  shown: -1.49,
  /**
   * Speech that starts from 0.6 s before the start of a line to 0.6 s after it, by 0.2 s: for
   * a line that follows another at once, after 0.3 s and after 1.2 s.
   */
  starts: [
    [-1.37, -1.15, -0.34, 2.94, 0.56, -1.09],
    [0.72, 0.5, 1.37, 3.96, 0.93, 0.08],
    [1.19, -0.05, 0.82, 3.75, 2.37, 0.68],
  ],
  /** A line that ends from 0.6 s before speech gives way to a pause to 1.2 s after it, by 0.3 s. */
  ends: [0.11, 1.02, 1.68, 0.95, -0.29, -0.42],
};

interface Line {
  at: Span;
  /** The weights of speech that starts with it. */
  starts: readonly number[];
}

/** The lines in order, each with the pause before it. */
function linesOf(spans: readonly Span[]): Line[] {
  let before = Number.NEGATIVE_INFINITY;
  return [...spans]
    .sort((a, b) => a[0] - b[0])
    .map((at) => {
      const pause = at[0] - before;
      before = Math.max(before, at[1]);
      return { at, starts: WEIGHTS.starts[pause < 0.3 ? 0 : pause < 1.2 ? 1 : 2] as number[] };
    });
}

/**
 * The speeds a file can have against the film, and how often that is. A thousandth is less than
 * a second in a short film, where a few stretches take chance for it: only a long one shows it.
 */
export const RATES: ReadonlyArray<[rate: number, often: number]> = [
  [1, 0.9],
  [1.001, 0.0003],
  [1 / 1.001, 0.0003],
  [25 / 23.976, 0.015],
  [23.976 / 25, 0.015],
  [25 / 24, 0.01],
  [24 / 25, 0.01],
];
export const MODEL = {
  /** How often no shift is right: another film, or lines that say nothing about the speech. */
  strange: 0.3,
  /** How often the shift changes from one stretch to the next. */
  cut: 0.01,
  /** How often what is heard has nothing to do with the lines: a song, a crowd, a sign read out. */
  odd: 0.15,
  /** Less speech than this in a stretch, in seconds, and it is left out. */
  quiet: 1,
  /** So much likelier than a shift at random, and a stretch tells by itself where it belongs. */
  clear: 10,
  /** So sure of its side of a cut, and a stretch counts for that side. */
  side: 0.9,
  /** Stretches that tell nothing in one place before it is left at that. */
  tries: 3,
  /** Stretches that have to tell the same before a file is moved. */
  proof: 3,
};

/** Half of the files are on time, most others are a little off, a few by minutes. */
const PRIOR = (() => {
  const p = new Float64Array(SIZE);
  let near = 0;
  for (let m = 0; m < SIZE; m++) near += Math.exp(-Math.abs(m - HALF) * (STEP / 8));
  for (let m = 0; m < SIZE; m++) {
    const off = Math.abs(m - HALF) * STEP;
    p[m] = (off < 0.35 ? 0.5 / 7 : 0) + (0.3 * Math.exp(-off / 8)) / near + 0.2 / SIZE;
  }
  return p;
})();

/** Speech that was already going on when the stretch began has no start in it. */
const startsIn = (h: Heard, [start]: Span) => start >= h.from + 0.15;
/** Speech that gives way to a pause, in the stretch. */
const endsIn = (h: Heard, k: number) => {
  const end = (h.speech[k] as Span)[1];
  return end <= h.to - 0.15 && (h.speech[k + 1]?.[0] ?? Number.POSITIVE_INFINITY) - end >= 0.6;
};

/**
 * For every shift, how much likelier the stretch is there than at a shift taken at random. In a
 * file of few lines most shifts have none in the stretch, which tells nothing: a shift that has
 * one is then compared with the others that do. The same goes for a file that may be a `part`.
 */
function likelihood(h: Heard, lines: readonly Line[], rate: number, part: boolean): Float64Array {
  const { spoken, shown, ends } = WEIGHTS;
  const out = new Float64Array(SIZE);
  const add = (m: number, by: number) => {
    if (m >= 0 && m < SIZE) out[m] = (out[m] as number) + by;
  };
  // Two spans overlap by an amount that rises, stays and falls with the shift between them,
  // in straight pieces. Only the bends are written down; two sums over them give the amount
  // for every shift at once.
  const bends = new Float64Array(SIZE + 1);
  /** How many lines each shift has in the stretch: first the changes in that, then their sum. */
  const within = new Int32Array(SIZE + 1);
  const count = (from: number, by: number) => {
    const m = Math.min(SIZE, Math.max(0, Math.ceil(from / STEP) + HALF));
    within[m] = (within[m] as number) + by;
  };
  let level = 0;
  let slope = 0;
  const bend = (shift: number, by: number) => {
    const at = shift / STEP + HALF;
    if (at >= SIZE) return;
    if (at < 0) {
      level -= by * at;
      slope += by;
      return;
    }
    const i = Math.floor(at);
    bends[i] = (bends[i] as number) + by * (1 - (at - i));
    bends[i + 1] = (bends[i + 1] as number) + by * (at - i);
  };
  const overlap = ([a0, a1]: Span, c0: number, c1: number, by: number) => {
    bend(a0 - c1, by);
    bend(a0 - c0, -by);
    bend(a1 - c1, -by);
    bend(a1 - c0, by);
  };
  const all: Span = [h.from, h.to];
  for (const { at, starts } of lines) {
    const c0 = at[0] * rate;
    const c1 = at[1] * rate;
    if (c1 < h.from - REACH) continue;
    if (c0 > h.to + REACH) break;
    overlap(all, c0, c1, shown * STEP);
    count(h.from - c1, 1);
    count(h.to - c0, -1);
    for (const [k, span] of h.speech.entries()) {
      overlap(span, c0, c1, spoken * STEP);
      if (startsIn(h, span)) {
        const m = Math.round((span[0] - c0) / STEP) + HALF + 6;
        for (let i = 0; i < 12; i++) add(m - i, starts[i >> 1] as number);
      }
      if (endsIn(h, k)) {
        const m = Math.round((span[1] - c1) / STEP) + HALF - 6;
        for (let i = 0; i < 18; i++) add(m + i, ends[Math.floor(i / 3)] as number);
      }
    }
  }
  let max = Number.NEGATIVE_INFINITY;
  for (let m = 0; m < SIZE; m++) {
    const v = (out[m] as number) + level;
    out[m] = v;
    if (v > max) max = v;
    slope += bends[m] as number;
    level += slope;
    if (m) within[m] = (within[m] as number) + (within[m - 1] as number);
  }
  let sum = 0;
  let some = 0;
  let n = 0;
  for (let m = 0; m < SIZE; m++) {
    const v = Math.exp((out[m] as number) - max);
    out[m] = v;
    sum += v;
    if (within[m]) {
      some += v;
      n++;
    }
  }
  const { odd } = MODEL;
  // Thousands of lines at one time, and those shifts may be left with nothing.
  // Before its first line and after its last any file has none, so those shifts do not count.
  const start = Math.max(-REACH, h.from - rate * (lines[lines.length - 1]?.at[1] ?? 0));
  const end = Math.min(REACH, h.to - rate * (lines[0]?.at[0] ?? 0));
  const few = some > 0 && (part || n * STEP < (end - start) / 2);
  const mean = few ? some / n : sum / SIZE;
  for (let m = 0; m < SIZE; m++)
    out[m] = few && !within[m] ? 1 : odd + ((1 - odd) * (out[m] as number)) / mean;
  return out;
}

/**
 * Forward over the stretches: each shift lasts, or changes to any other. `log` is the
 * logarithm of how well one speed explains all that was heard.
 */
function forward(likely: readonly Float64Array[]): { log: number; ahead: Float64Array[] } {
  const { cut } = MODEL;
  const ahead: Float64Array[] = [];
  let log = 0;
  let stay = 0;
  for (const [k, e] of likely.entries()) {
    const a = new Float64Array(SIZE);
    const before = ahead[k - 1];
    let sum = 0;
    for (let m = 0; m < SIZE; m++) {
      const p = before ? stay * (before[m] as number) + cut / SIZE : (PRIOR[m] as number);
      const v = p * (e[m] as number);
      a[m] = v;
      sum += v;
    }
    log += Math.log(sum);
    stay = (1 - cut) / sum;
    ahead.push(a);
  }
  return { log, ahead };
}

/** And back: for each stretch, how likely every shift is given all of them. Takes over `ahead`. */
function backward(likely: readonly Float64Array[], ahead: Float64Array[]): Float64Array[] {
  const { cut } = MODEL;
  const back = new Float64Array(SIZE).fill(1);
  for (let k = ahead.length - 1; k >= 0; k--) {
    const a = ahead[k] as Float64Array;
    const e = likely[k] as Float64Array;
    let sum = 0;
    let all = 0;
    for (let m = 0; m < SIZE; m++) {
      const b = back[m] as number;
      const v = (a[m] as number) * b;
      a[m] = v;
      sum += v;
      back[m] = b * (e[m] as number);
      all += back[m] as number;
    }
    // Kept near 1: after a hundred stretches it would not fit in a number.
    const stay = ((1 - cut) * SIZE) / all;
    for (let m = 0; m < SIZE; m++) {
      a[m] = (a[m] as number) / sum;
      back[m] = stay * (back[m] as number) + cut;
    }
  }
  return ahead;
}

const shiftAt = (m: number) => (m - HALF) * STEP;

/** The weight of `a` within `NEAR` of `shift`, the middle of that weight, and its highest value. */
function around(a: Float64Array, shift: number): { mass: number; middle: number; peak: number } {
  let mass = 0;
  let peak = 0;
  let sum = 0;
  const from = Math.max(0, Math.ceil((shift - NEAR) / STEP - 1e-6) + HALF);
  const to = Math.min(SIZE - 1, Math.floor((shift + NEAR) / STEP + 1e-6) + HALF);
  for (let m = from; m <= to; m++) {
    mass += a[m] as number;
    peak = Math.max(peak, a[m] as number);
    sum += (a[m] as number) * shiftAt(m);
  }
  return { mass, middle: mass ? sum / mass : shift, peak };
}

/** Listens along: stretches in any order, an answer after each. */
export class Aligner {
  private readonly lines: Line[];
  private readonly heard: Array<{ h: Heard; likely: Float64Array[] }> = [];
  /** The speeds that are still in question. */
  private rates = RATES;

  /** `lines` as the file has them, which may be only a `part` of what is said. */
  constructor(
    lines: readonly Span[],
    private readonly part = false,
  ) {
    this.lines = linesOf(lines);
  }

  add(h: Heard): void {
    // Where nobody speaks nothing is told: lines are shown over songs and signs too.
    if (h.speech.reduce((s, [a, b]) => s + b - a, 0) < MODEL.quiet) return;
    const { lines, part, rates } = this;
    this.heard.push({ h, likely: rates.map(([rate]) => likelihood(h, lines, rate, part)) });
    this.heard.sort((a, b) => a.h.from - b.h.from);
  }

  place(): Placed {
    const { heard, rates } = this;
    const likely = rates.map((_, r) => heard.map((x) => x.likely[r] as Float64Array));
    const fits = likely.map(forward);
    const strange = Math.log(MODEL.strange);
    const logs = fits.map((f, r) => f.log + Math.log(rates[r]?.[1] as number));
    const top = Math.max(...logs, strange);
    const total = [...logs, strange].reduce((s, l) => s + Math.exp(l - top), 0);
    const chance = logs.map((l) => Math.exp(l - top) / total);
    const best = logs.indexOf(Math.max(...logs));
    const rate = rates[best]?.[0] as number;
    // A speed that is out of the question has no say in where a stretch belongs.
    const shifts = fits.map(({ ahead }, r) =>
      r === best || (chance[r] as number) > 1e-3
        ? backward(likely[r] as Float64Array[], ahead)
        : null,
    );

    const found = (shifts[best] as Float64Array[]).map((a) => {
      let peak = 0;
      for (let m = 1; m < SIZE; m++) if ((a[m] as number) > (a[peak] as number)) peak = m;
      return around(a, shiftAt(peak)).middle;
    });
    // Another speed may put a stretch at the same place in the file: that is no doubt.
    const mass = (k: number, shift: number) => {
      const { from, to } = (heard[k] as (typeof heard)[number]).h;
      const t = (from + to) / 2;
      let sum = 0;
      for (const [r, [other]] of rates.entries()) {
        const a = shifts[r]?.[k];
        if (a) sum += (chance[r] as number) * around(a, t - (other * (t - shift)) / rate).mass;
      }
      return sum;
    };
    let sure = 0;
    let count = 0;
    for (const [k, middle] of found.entries()) {
      const { from, to } = (heard[k] as (typeof heard)[number]).h;
      const within = this.lines.filter(
        ({ at: [a, b] }) => rate * b + middle > from && rate * a + middle < to,
      ).length;
      count += within;
      // Next to a cut, which side a stretch is on is a question of where the cut is.
      const sides = [middle];
      for (const near of [found[k - 1], found[k + 1]])
        if (near !== undefined && sides.every((x) => Math.abs(x - near) > 2 * NEAR))
          sides.push(near);
      sure += within * sides.reduce((sum, x) => sum + mass(k, x), 0);
    }
    sure /= count || 1;

    // Only stretches that tell by themselves where they belong make a part; the rest follow.
    const tells = heard.map(
      ({ likely }, k) => around(likely[best] as Float64Array, found[k] as number).peak,
    );
    const alone = tells.map((x) => x >= MODEL.clear);
    const clear = heard.flatMap(({ h }, k) => {
      const shift = found[k] as number;
      // On either side of a cut there are two shifts to choose from, and little decides.
      const last = found[alone.lastIndexOf(true, k - 1)] ?? shift;
      const next = found[alone.indexOf(true, k + 1)] ?? shift;
      const chosen =
        k > 0 &&
        Math.abs(last - next) > NEAR &&
        (tells[k] as number) > 1 &&
        mass(k, shift) > MODEL.side;
      return alone[k] || chosen ? [{ from: h.from, to: h.to, shift }] : [];
    });
    const parts: Placed['parts'] = [];
    const cuts: Span[] = [];
    for (const [k, c] of clear.entries()) {
      const last = clear[k - 1];
      if (last && Math.abs(last.shift - c.shift) <= NEAR) continue;
      if (last) cuts.push([last.to, c.from]);
      parts.push({ from: last ? (last.to + c.from) / 2 : 0, shift: c.shift });
    }
    if (!parts.length) parts.push({ from: 0, shift: found[0] ?? 0 });
    // A speed that is as far behind as this is not looked at again.
    const left = (_: unknown, r: number) => (logs[r] as number) > (logs[best] as number) - 25;
    this.rates = rates.filter(left);
    for (const x of heard) x.likely = x.likely.filter(left);
    const p = { rate, parts, sure, agree: clear.length, strange: Math.exp(strange - top) / total };
    return { ...p, open: this.open(p, clear, cuts) };
  }

  /** Where the file could still go another way than it seems. */
  private open(p: Omit<Placed, 'open'>, clear: Array<{ from: number; to: number }>, cuts: Span[]) {
    const first = clear[0];
    const last = clear[clear.length - 1];
    if (!first || !last) return [];
    const start = p.rate * (this.lines[0]?.at[0] as number) + (p.parts[0]?.shift as number);
    const end =
      p.rate * (this.lines[this.lines.length - 1]?.at[1] as number) +
      (p.parts[p.parts.length - 1]?.shift as number);
    const tried = (a: number, b: number) =>
      this.heard.filter(({ h }) => h.from >= a && h.from < b).length;
    // Past the last stretch that fits there may be a cut: when others there do not fit, or
    // when nothing was heard in the last quarter. The same before the first.
    const far = (a: number, b: number) => {
      const n = tried(a, b);
      return n < MODEL.tries && (n > 0 || b - a > (end - start) / 4);
    };
    if (far(last.to, end)) return [[(last.to + end) / 2, end] as Span, [last.to, end] as Span];
    if (far(start, first.from))
      return [[start, (start + first.from) / 2] as Span, [start, first.from] as Span];
    // Two may agree by chance.
    if (!cuts.length && clear.length < MODEL.proof) {
      const gaps = clear.map((c, k): Span => [clear[k - 1]?.to ?? start, c.from]);
      gaps.push([last.to, end]);
      gaps.sort((x, y) => y[1] - y[0] - (x[1] - x[0]));
      return gaps.slice(0, 1).flatMap(([a, b]): Span[] => [
        [a + (b - a) / 3, b - (b - a) / 3],
        [a, b],
      ]);
    }
    for (const [a, b] of cuts) {
      const third = (b - a) / 3;
      if (third > 10 && tried(a, b) < MODEL.tries)
        return [[a + third, b - third] as Span, [a, b] as Span];
    }
    return [];
  }
}
