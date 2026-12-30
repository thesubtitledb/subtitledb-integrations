/**
 * Which cue is on screen, and what its text is made of. Pure, so it runs under Node.
 */
import type { Cue } from '@subtitledb/core';

/**
 * The cues showing at `ms`, in file order. `offsetMs` moves the subtitle: positive
 * shows every line later. Cues are sorted by start, so a binary search finds the last
 * one that has started and the walk back stops at the first that ended long before.
 */
export function cuesAt(cues: readonly Cue[], ms: number, offsetMs = 0): Cue[] {
  const t = ms - offsetMs;
  let lo = 0;
  let hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((cues[mid] as Cue).start <= t) lo = mid + 1;
    else hi = mid;
  }
  const out: Cue[] = [];
  // Overlapping cues are rare and short; a lookback of 16 covers every file seen.
  for (let i = lo - 1; i >= 0 && i >= lo - 16; i--) {
    const c = cues[i] as Cue;
    if (c.end > t) out.unshift(c);
  }
  return out;
}

/** Sorted by start, as cuesAt needs. A file is usually sorted already. */
export function sortCues(cues: readonly Cue[]): Cue[] {
  return [...cues].sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * Two subtitles as one, for a text track: a new cue at every change, with `upper` over
 * `lower`. As cues of their own the browser would stack them in an order of its choosing.
 */
export function stacked(upper: readonly Cue[], lower: readonly Cue[]): Cue[] {
  const edges = [...new Set([...upper, ...lower].flatMap((c) => [c.start, c.end]))].sort(
    (a, b) => a - b,
  );
  const out: Cue[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const start = edges[i] as number;
    const text = [...cuesAt(upper, start), ...cuesAt(lower, start)]
      .map((c) => c.text)
      .filter(Boolean)
      .join('\n');
    if (text) out.push({ start, end: edges[i + 1] as number, text });
  }
  return out;
}

/** The value of `a`, which is sorted, nearest to `t`, less `t`. */
export function gap(a: readonly number[], t: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((a[mid] as number) < t) lo = mid + 1;
    else hi = mid;
  }
  const after = (a[lo] ?? Number.POSITIVE_INFINITY) - t;
  const before = (a[lo - 1] ?? Number.NEGATIVE_INFINITY) - t;
  return after < -before ? after : before;
}

/** Edges this close are made one edge, in milliseconds. */
const SNAP = 500;

/** `second` with the edges that nearly meet an edge of `first` made to meet it. */
export function together(first: readonly Cue[], second: readonly Cue[]): Cue[] {
  const starts = first.map((c) => c.start);
  const ends = first.map((c) => c.end).sort((x, y) => x - y);
  const sorted = [...second].sort((x, y) => x.start - y.start || x.end - y.end);
  const out: Cue[] = [];
  sorted.forEach((c, i) => {
    const ds = gap(starts, c.start);
    const de = gap(ends, c.end);
    let start = Math.abs(ds) <= SNAP ? c.start + ds : c.start;
    let end = Math.abs(de) <= SNAP ? c.end + de : c.end;
    // Two lines that followed each other still do, where the first has one long line.
    const before = sorted[i - 1];
    const after = sorted[i + 1];
    if (before && before.end <= c.start) start = Math.max(start, out[i - 1]?.end ?? start);
    if (after && c.end <= after.start) end = Math.min(end, after.start);
    out.push(end > start ? { ...c, start, end } : c);
  });
  return out;
}

/**
 * The start of the line to go back to: the one being said, or the one before when it has
 * only begun. Null before the first line.
 */
export function repeatFrom(cues: readonly Cue[], ms: number): number | null {
  let i = cues.length - 1;
  while (i > 0 && (cues[i] as Cue).start > ms - 1000) i--;
  const start = cues[i]?.start ?? Number.POSITIVE_INFINITY;
  return start <= ms ? start : null;
}

/** A run of cue text and the styles it sits inside. */
export interface Span {
  text: string;
  b: boolean;
  i: boolean;
  u: boolean;
}

/**
 * Cue text as styled runs, one array per line. Only b, i and u survive; every other
 * tag (voice, class, ruby, timestamps) is dropped and its text kept. Entities are
 * decoded here because the text is set with textContent, never innerHTML.
 */
export function cueLines(text: string): Span[][] {
  const lines: Span[][] = [];
  const open = { b: 0, i: 0, u: 0 };
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line: Span[] = [];
    for (const part of raw.split(/(<\/?[^>]*>)/)) {
      if (!part) continue;
      const tag = /^<(\/?)([biu])(?:[.\s][^>]*)?>$/i.exec(part);
      if (tag) {
        const k = (tag[2] as string).toLowerCase() as 'b' | 'i' | 'u';
        open[k] = Math.max(0, open[k] + (tag[1] ? -1 : 1));
        continue;
      }
      if (part.startsWith('<') && part.endsWith('>')) continue;
      const t = decode(part);
      if (t) line.push({ text: t, b: open.b > 0, i: open.i > 0, u: open.u > 0 });
    }
    lines.push(line);
  }
  while (lines.length && !lines[lines.length - 1]?.length) lines.pop();
  return lines;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  nbsp: ' ',
  lrm: '‎',
  rlm: '‏',
  quot: '"',
  apos: "'",
};

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** By how much most lines were moved, in milliseconds. Some may be gone. */
export function movedBy(was: readonly Cue[], now: readonly Cue[]): number {
  const by: number[] = [];
  let i = 0;
  for (const c of now) {
    let at = i;
    while (at < was.length && was[at]?.text !== c.text) at++;
    if (at === was.length) continue;
    by.push(c.start - (was[at] as Cue).start);
    i = at + 1;
  }
  return Math.round(by.sort((a, b) => a - b)[by.length >> 1] ?? 0);
}

/** "+1.5 s", "-0.25 s", "0 s": the offset as the popup shows it. */
export function formatOffset(ms: number): string {
  if (!ms) return '0 s';
  const s = (Math.abs(ms) / 1000).toFixed(2).replace(/\.?0+$/, '');
  return `${ms > 0 ? '+' : '-'}${s} s`;
}
