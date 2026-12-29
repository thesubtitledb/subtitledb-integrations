/**
 * The lines of a broadcast as television shows them: a word comes as it is said, at the end of the
 * last line, and no word that is there moves. A full line goes up one row, and is not touched any
 * more. What is written late catches up, and what was heard wrong is put right in the last line.
 */
import type { Cue } from '@subtitledb/core';

/** What was said longer ago is of no use any more, in ms. */
const OLD = 8000;
/** From one word to the next where they are late, and where they are very late. */
const NEXT_MS = 120;
const HURRY_MS = 50;
const BEHIND = 2500;
/** The lines stay for so long after the last word. */
const STAYS = 3000;
/** Nobody says more characters in a second: a line that is seen for longer was said before. */
const PACE = 12;
/** Written again, a word may be so much earlier or later. */
const MOVES = 2000;

interface Word {
  text: string;
  at: number;
}

let segmenter: Intl.Segmenter | undefined;
/** With the space before it, if any. Chinese, Japanese and Thai have none. */
function split(text: string): string[] {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.includes(' ') || line.length < 12) return line.split(/(?= )/);
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'word' });
  return Array.from(segmenter.segment(line), (s) => s.segment);
}

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]/g;
const room = (text: string) => text.length + (text.match(WIDE)?.length ?? 0);
const bare = (w: Word) => w.text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** The words of the cues near `now`, each when it is said. */
function wordsOf(cues: readonly Cue[], now: number): Word[] {
  return cues
    .filter((c) => c.end > now - OLD && c.start <= now)
    .flatMap((c) => {
      const plain = c.text.replace(/<[^>]*>/g, '');
      const took = Math.min(c.end - c.start, (plain.length * 1000) / PACE);
      let chars = 0;
      return split(plain).map((text, i) => {
        const at = c.start + (took * chars) / Math.max(1, plain.length);
        chars += text.length;
        // The first word of a line comes after the one before it.
        return { text: i || !/^[\p{L}\p{N}"'(¿¡-]/u.test(text) ? text : ` ${text}`, at };
      });
    });
}

export class Roll {
  private upper = '';
  /** The last words that will not change any more. */
  private fixed: Word[] = [];
  /** Nothing from before this is seen again. */
  private from = Number.NEGATIVE_INFINITY;
  /** How many words of the last line are seen. */
  private count = 0;
  private wordAt = 0;
  private saidAt = Number.NEGATIVE_INFINITY;
  private seen = '';

  /** What is seen at `now`, in ms of the video, at `clock`. No line is longer than `most`. */
  step(cues: readonly Cue[], now: number, clock: number, most: number): string[] {
    // The viewer went back, or its clock began anew.
    if (now < this.saidAt - 1000 || now > this.saidAt + 60_000) this.clear(now - OLD);
    const due = this.onward(wordsOf(cues, now)).filter((w) => w.at <= now);
    this.count = Math.min(this.count, due.length);
    const next = due[this.count];
    if (next) {
      const late = now - next.at > BEHIND ? HURRY_MS : NEXT_MS;
      if (clock - this.wordAt >= late) {
        this.wordAt = clock;
        this.saidAt = now;
        this.count++;
      }
    } else if (now - this.saidAt > STAYS && this.seen) this.clear(due.at(-1)?.at ?? this.from);
    let line = due.slice(0, this.count);
    // As many as fit, and the rest is the next line.
    for (let n = 1; n < line.length; n++) {
      if (room(textOf(line.slice(0, n + 1))) <= most) continue;
      this.upper = textOf(line.slice(0, n));
      this.fixed = [...this.fixed, ...line.slice(0, n)].slice(-3);
      this.from = (line[n - 1] as Word).at;
      line = line.slice(n);
      this.count = line.length;
      n = 0;
    }
    this.seen = textOf(line);
    return [this.upper, this.seen].filter(Boolean);
  }

  /**
   * The words that come after those that are fixed. Those may be somewhat elsewhere where the
   * sentence was written again: they are found by what they are, or else by when they were.
   */
  private onward(words: Word[]): Word[] {
    const { fixed, from } = this;
    for (let n = fixed.length; n > 0; n--) {
      const last = fixed.slice(-n).map(bare);
      const ends = words.flatMap((w, i) => {
        const there = i >= n - 1 && last.every((x, k) => x === bare(words[i - n + 1 + k] as Word));
        const off = Math.abs(w.at - from);
        // One word alone may be another one that is the same.
        return there && off < (n > 1 ? MOVES : MOVES / 4) ? [{ i, off }] : [];
      });
      const best = ends.sort((a, b) => a.off - b.off)[0];
      if (best) return words.slice(best.i + 1);
    }
    return words.filter((w) => w.at > from + 1);
  }

  private clear(at: number): void {
    this.upper = '';
    this.seen = '';
    this.count = 0;
    this.saidAt = at;
    this.fixed = [];
    this.from = at;
  }
}

const textOf = (words: Word[]) =>
  words
    .map((w) => w.text)
    .join('')
    .trim();
