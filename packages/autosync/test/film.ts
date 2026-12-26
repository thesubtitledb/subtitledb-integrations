/** A made-up film: when somebody speaks, and the subtitle that was written for it. */
import type { Heard, Span } from '../src/align.js';
import type { Sound } from '../src/search.js';

/** The same numbers on every run. */
export function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** `minutes` of talk with pauses of all lengths, and scenes in which nobody speaks. */
export function film(minutes: number, seed = 1): { speech: Span[]; duration: number } {
  const r = rng(seed);
  const duration = minutes * 60;
  const speech: Span[] = [];
  let t = 20;
  while (t < duration - 30) {
    const long = 0.8 + r() * 3.2;
    speech.push([t, t + long]);
    t += long + (r() < 0.55 ? 0.25 + r() * 0.6 : r() < 0.85 ? 1.3 + r() * 4 : 10 + r() * 25);
  }
  return { speech, duration };
}

/** Hears what is said in `speech`, and keeps count. */
export function sound(speech: readonly Span[], duration: number): Sound & { heard: number } {
  const s = {
    heard: 0,
    duration: async () => duration,
    hear: async (from: number, to: number): Promise<Heard> => {
      s.heard += to - from;
      const said = speech.flatMap(([a, b]): Span[] =>
        b > from && a < to ? [[Math.max(a, from), Math.min(b, to)]] : [],
      );
      return { from, to, speech: said };
    },
  };
  return s;
}

/** Lines as people write them: a little early or late, and on screen longer than the words. */
export function linesFor(speech: readonly Span[], seed = 2): Span[] {
  const r = rng(seed);
  return speech.map(([a, b]) => [a - 0.1 + r() * 0.25, b + 0.1 + r() * 0.6]);
}

export const srt = (lines: readonly Span[]): string =>
  lines.map(([a, b], i) => `${i + 1}\n${clock(a)} --> ${clock(b)}\nLine ${i + 1}\n`).join('\n');

const clock = (s: number) =>
  new Date(Math.round(s * 1000)).toISOString().slice(11, 23).replace('.', ',');
