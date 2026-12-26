/**
 * Model segments to subtitle cues, and the store that holds them by tier.
 *
 * Whisper's segments are not subtitles: they run long, they repeat when the decoder
 * loops, and on silence they invent gratitude. This turns them into lines a viewer
 * can read, keyed so a better pass over the same seconds replaces a worse one.
 */
import { SEAM } from './schedule.js';

export type Tier = 'live' | 'quality';

export interface Segment {
  t0: number;
  t1: number;
  text: string;
  /** No-speech probability. */
  nsp: number;
  /** How sure the model is of it: the mean log probability of its tokens, as a probability. */
  p: number;
  tokens?: Array<{ text: string; t0: number; t1: number; p: number }>;
}

export interface Cue {
  start: number;
  end: number;
  text: string;
  tier: Tier;
}

/** Lines the model produces on silence, music and credits. Dropped whole. */
const JUNK = [
  /^[\s.,!?♪♫\-_"'()[\]]*$/,
  // No letter or digit at all: "****", "...".
  /^[^\p{L}\p{N}]*$/u,
  /^\s*[[(（].*[\])）]\s*$/,
  /^\s*(thank you|thanks|thank you for watching|thanks for watching)[.!\s]*$/i,
  /^\s*subtitles? by\b/i,
  /^\s*sub(s|titles)? (made )?by\b/i,
  /^\s*transcribed by\b/i,
  /^\s*(please )?(like|subscribe)\b/i,
  /^\s*www\./i,
  /^\s*you\s*$/i,
];

/**
 * A line the model was less sure of than this is dropped: it is made up far more often
 * than heard. Whisper's own mark of a failed decode, a mean log probability of -1.
 */
export const SURE = Math.exp(-1);

export const MAX_CHARS = 84;
export const MIN_DUR = 0.6;
export const MAX_DUR = 7;

export function isJunk(text: string): boolean {
  return JUNK.some((re) => re.test(text));
}

/**
 * Collapse a text the decoder looped on: a phrase said twice or more in a row to
 * once, a single word three times or more to once ("no no" is speech).
 */
function unloop(text: string): string {
  // Words end at whitespace or punctuation, not at \b: "****" has no word boundary.
  return (
    text
      .replace(/(?<![^\s,.!?])(\S+(?:\s+\S+){1,6}?)(?:[,.\s]+\1(?![^\s,.!?]))+/gi, '$1')
      .replace(/(?<![^\s,.!?])(\S+)(?:[,.\s]+\1(?![^\s,.!?])){2,}/gi, '$1')
      // Inside a word, five times or more: "s-s-s-s-s-see" to "s-s-s-see". Not digits.
      .replace(/([^\s\d]{1,6}?)\1{4,}/g, '$1$1$1')
  );
}

/**
 * A segment the decoder looped on: twelve words or more made of a few word triples
 * said over and over ("**** of **** of ..."), or one word stuck ("s-s-s-s-..."). Collapsed, it is still not what was
 * said, so it is dropped whole.
 */
export function looped(text: string): boolean {
  // One word the decoder stuck in: "s-s-s-s-s-s-s-s-s-s-...".
  if (/([^\s\d]{1,6}?)\1{7,}/.test(text)) return true;
  const w = text.toLowerCase().split(/\s+/).filter(Boolean);
  if (w.length < 12) return false;
  const tri = new Set<string>();
  for (let i = 0; i + 2 < w.length; i++) tri.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
  return tri.size / (w.length - 2) < 0.4;
}

/** The most segments in a row the decoder is seen to say again. */
const LOOP = 4;
/** Said again this many seconds later, it was set too early the first time. */
const LATER = 5;

/** What was said and then said again right after, once: `said` has just got its last segment. */
function once(said: Array<{ text: string; at: number }>): void {
  for (let k = 1; k <= LOOP && 2 * k <= said.length; k++) {
    const [first, again] = [said.slice(-2 * k, -k), said.slice(-k)];
    if (first.some((s, i) => s.text !== again[i]?.text)) continue;
    const later = (again[0]?.at ?? 0) - (first[0]?.at ?? 0) >= LATER;
    // The next one is as far from this one, in a stutter.
    if (!later)
      first.forEach((s, i) => {
        s.at = again[i]?.at ?? s.at;
      });
    said.splice(later ? -2 * k : -k, k);
    return;
  }
}

/** Letters in a second of unhurried speech. */
const PACE = 14;

/**
 * Segments of one window to cues. Drops silence and junk, collapses repeats, splits
 * long lines where they read best, and clamps every cue to the window. `spans` is where
 * the voice detector heard speech: a line is split in its pauses when it has any.
 */
export function segmentsToCues(
  segments: Segment[],
  tier: Tier,
  t0: number,
  t1: number,
  spans: ReadonlyArray<readonly [number, number]> = [],
): Cue[] {
  const said: Array<{ text: string; at: number; cues: Cue[] }> = [];
  for (const s of segments) {
    if (s.p < SURE || (s.nsp > 0.6 && s.p < 0.5)) continue;
    // U+FFFD: half a character, where the decoder split one across two tokens.
    const raw = s.text.replace(/�/g, '').trim().replace(/\s+/g, ' ');
    if (looped(raw)) continue;
    const text = unloop(raw);
    if (!text || isJunk(text)) continue;
    let { tokens } = s;
    let start = Math.max(t0, s.t0);
    const end = Math.min(t1, Math.max(s.t1, start + MIN_DUR));
    if (end - start <= 0.05) continue;
    // The first segment begins with the window, whatever is heard there. One that takes far
    // longer than its words do has them at its end, after a noise.
    const need = room(text) / PACE;
    if (start < t0 + 0.15 && end - start > Math.max(4, 3 * need + 1)) {
      start = end - Math.max(MIN_DUR, 2 * need);
      tokens = undefined;
    }
    const cues = split(text, start, end, tokens, spans).map((piece) => ({ ...piece, tier }));
    said.push({ text: text.toLowerCase(), at: s.t0, cues });
    once(said);
  }
  const out = said.flatMap((s) => s.cues);
  // Cues must not overlap in time: a cue's end is clipped to the next cue's start.
  for (let i = 0; i + 1 < out.length; i++) {
    const a = out[i] as Cue;
    const b = out[i + 1] as Cue;
    if (a.end > b.start) a.end = Math.max(a.start + 0.2, b.start);
  }
  return out;
}

interface Word {
  text: string;
  t0: number;
  t1: number;
}

/** Characters as they take up a line: one of a full-width script takes the room of two. */
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]/gu;
const room = (text: string) => text.length + (text.match(WIDE)?.length ?? 0);
/** A pause between two sentences worth two lines, in seconds. */
const PAUSE = 0.35;

/** The words of a text without spaces: Chinese, Japanese, Thai, Lao, Khmer and Burmese have none. */
let segmenter: Intl.Segmenter | undefined;
function unspaced(text: string): string[] {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' });
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/** The words of a line with the time of each, from the model's tokens or by their share of it. */
function wordsOf(text: string, start: number, end: number, tokens: Segment['tokens']): Word[] {
  const spaced = text.includes(' ');
  const parts = spaced ? text.split(' ') : unspaced(text);
  const said = tokens?.reduce((n, k) => n + k.text.length, 0) ?? 0;
  const at = (chars: number, after: boolean): number => {
    if (!tokens || !said) return start + ((end - start) * chars) / text.length;
    // A leading space counts to the word it comes before, in the tokens and not in the text.
    let left = (chars / text.length) * said;
    for (const k of tokens) {
      if (after ? left <= k.text.length + 1e-6 : left < k.text.length - 1e-6)
        return after ? k.t1 : k.t0;
      left -= k.text.length;
    }
    return end;
  };
  let chars = 0;
  return parts.map((part) => {
    const t0 = at(chars, false);
    const t1 = at(chars + part.length, true);
    chars += part.length + (spaced ? 1 : 0);
    return { text: part, t0: Math.min(t0, t1), t1 };
  });
}

/**
 * One line in pieces a viewer can read, cut where it reads best: after a sentence, in a
 * pause, after a comma, and failing those near the middle. Two sentences with a pause
 * between them are two lines even when they would fit in one.
 */
function split(
  text: string,
  start: number,
  end: number,
  tokens: Segment['tokens'],
  spans: ReadonlyArray<readonly [number, number]>,
): Array<Pick<Cue, 'start' | 'end' | 'text'>> {
  const words = wordsOf(text, start, end, tokens);
  const join = text.includes(' ') ? ' ' : '';
  const gaps = spans.slice(1).map(([b], i) => [(spans[i] as readonly [number, number])[1], b]);
  /** The pause the voice detector heard between word `i` and the one before it, if any. */
  const pause = (i: number) => {
    const a = (words[i - 1] as Word).t1;
    const b = (words[i] as Word).t0;
    return gaps.find(([x, y]) => (x as number) < b + 0.4 && (y as number) > a - 0.4);
  };
  const pieces: Array<{ from: number; to: number }> = [];
  const cut = (from: number, to: number): void => {
    const said = words.slice(from, to);
    const line = said.map((w) => w.text).join(join);
    const long =
      room(line) > MAX_CHARS || (said.at(-1) as Word).t1 - (said[0] as Word).t0 > MAX_DUR;
    let best = -1;
    let most = Number.NEGATIVE_INFINITY;
    let left = 0;
    for (let i = from + 1; i < to; i++) {
      const before = (words[i - 1] as Word).text;
      left += before.length + join.length;
      // Without spaces a full stop is a word of its own, and no line begins with one.
      if (!join && /^[\p{Pe}\p{Pf}\p{Po}]/u.test((words[i] as Word).text)) continue;
      const p = pause(i);
      const quiet = p ? (p[1] as number) - (p[0] as number) : 0;
      const sentence = /[.!?…。！？]["'”’)]*$/.test(before);
      if (!long && !(sentence && quiet >= PAUSE)) continue;
      const share = left / line.length;
      const score =
        (sentence ? 3 : /[,;:،、，；：–—-]$/.test(before) ? 1 : 0) +
        Math.min(1.5, 3 * quiet) -
        3 * Math.abs(share - 0.5) -
        // A word or two alone on screen reads worse than a cut in a poorer place.
        (Math.min(left, line.length - left) < 8 ? 2 : 0);
      if (score > most) {
        most = score;
        best = i;
      }
    }
    if (best < 0) pieces.push({ from, to });
    else {
      cut(from, best);
      cut(best, to);
    }
  };
  cut(0, words.length);
  // Each piece from its first word to its last, the pause between two left off both.
  const out = pieces.map(({ from, to }) => ({
    start: (words[from] as Word).t0,
    end: (words[to - 1] as Word).t1,
    text: words
      .slice(from, to)
      .map((w) => w.text)
      .join(join),
  }));
  const least = Math.min(0.3, (end - start) / out.length);
  out.forEach((p, i) => {
    const prev = out[i - 1];
    if (!prev) p.start = start;
    else {
      const quiet = pause((pieces[i] as { from: number }).from);
      prev.end = quiet ? (quiet[0] as number) : p.start;
      p.start = quiet ? (quiet[1] as number) : p.start;
      // In order, inside the segment, and none too short to see.
      prev.end = Math.max(prev.end, prev.start + least);
      p.start = Math.max(p.start, prev.end);
    }
  });
  for (let i = out.length - 1, last = end; i >= 0; i--) {
    const p = out[i] as { start: number; end: number };
    p.end = i === out.length - 1 ? end : Math.min(p.end, last);
    p.start = Math.max(start, Math.min(p.start, p.end - least));
    last = p.start;
  }
  return out;
}

/**
 * Pull a cue off silence. Whisper places a segment a second or two early or late
 * when the encoder context is trimmed; the VAD knows where the voice is. A start in
 * a gap moves forward to the next speech inside the cue, an end in a gap back to the
 * previous. Nothing is merged and nothing is widened.
 */
export function trimToSpeech(cues: Cue[], spans: Array<[number, number]>): Cue[] {
  if (spans.length === 0) return cues;
  // An edge on the far side of a span is off it: a start where the voice stops, or an end
  // where it begins, belongs to the other line.
  const startOn = (t: number) => spans.some(([a, b]) => a - 0.15 <= t && t < b - 0.1);
  const endOn = (t: number) => spans.some(([a, b]) => a + 0.1 < t && t <= b + 0.15);
  return cues.map((c) => {
    let { start, end } = c;
    if (!startOn(start)) {
      const next = spans.find(([a]) => a > start && a < end);
      if (next) start = next[0];
    }
    if (!endOn(end)) {
      const prev = spans.filter(([, b]) => b < end && b > start).at(-1);
      if (prev) end = prev[1];
    }
    return end - start >= MIN_DUR ? { ...c, start, end } : c;
  });
}

/** Reading speed, the shortest time on screen, and the gap the screen does not blink for. */
export const READ_CPS = 17;
export const MIN_HOLD = 1.2;
export const BRIDGE = 1;

/**
 * The cues as they are shown. A cue ends where the voice stops, so a short line said
 * fast flashes, and the screen blinks between two lines said close together. On
 * screen a line stays up for its reading time (at least MIN_HOLD), a gap to the next
 * line under BRIDGE is closed, and no line runs into the next. The heard times are
 * kept for everything else. `cues` sorted by start.
 */
export function held(cues: readonly Cue[]): Cue[] {
  return cues.map((c, i) => {
    const next = cues[i + 1]?.start ?? Number.POSITIVE_INFINITY;
    const read = Math.min(MAX_DUR, Math.max(MIN_HOLD, c.text.length / READ_CPS));
    let end = Math.max(c.end, c.start + read);
    if (next - end < BRIDGE) end = next;
    end = Math.min(end, next);
    return end > c.start ? { ...c, end } : c;
  });
}

export type CueListener = (added: Cue[], removed: Cue[]) => void;

/** Cues by time, replaceable per span, with one listener for the renderer. */
export class CueStore {
  cues: Cue[] = [];
  private listeners = new Set<CueListener>();

  listen(fn: CueListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Put the cues of one window in, removing what was there. A live window never
   * removes quality cues: the better tier wins whichever order they arrive in. Of a
   * live line that a quality window cuts in two, the rest stays: that tier may never
   * come to the window next to it. Where it is `silent` a line that ends after it is said
   * after it, however short.
   */
  replace(t0: number, t1: number, cues: Cue[], tier: Tier, silent = false): void {
    const removed: Cue[] = [];
    const kept: Cue[] = [];
    const rests: Cue[] = [];
    for (const c of this.cues) {
      const overlaps = c.start < t1 && c.end > t0;
      if (!overlaps || (tier === 'live' && c.tier === 'quality')) {
        kept.push(c);
        continue;
      }
      removed.push(c);
      if (tier === c.tier) continue;
      if (t0 - c.start >= SEAM) rests.push({ ...c, end: t0 });
      if (c.end - t1 >= (silent ? 0.05 : SEAM)) rests.push({ ...c, start: t1 });
    }
    // Live cues landing on a quality span are dropped rather than doubled.
    const added =
      tier === 'live'
        ? cues.filter(
            (c) => !kept.some((k) => k.tier === 'quality' && k.start < c.end && k.end > c.start),
          )
        : rests.concat(cues);
    this.cues = kept.concat(added).sort((a, b) => a.start - b.start);
    if (added.length || removed.length) for (const fn of this.listeners) fn(added, removed);
  }

  /** Whether a tier has a line there. */
  has(t0: number, t1: number, tier: Tier): boolean {
    return this.cues.some((c) => c.tier === tier && c.start < t1 && c.end > t0);
  }

  clear(): void {
    const removed = this.cues;
    this.cues = [];
    if (removed.length) for (const fn of this.listeners) fn([], removed);
  }
}
