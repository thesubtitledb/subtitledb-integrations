/**
 * The Jellyfin plugin has this code in C#. Its tests make up the same film, spoil its lines in
 * the same ways and read the same answers, so a change to one that is not in the other fails.
 *
 * After a change to both: UPDATE=1 npx vitest run packages/autosync/test/shared.test.ts, and
 * npm run lint:fix.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { Aligner, type Span } from '../src/align.js';
import { LIMITS, PATIENT, search } from '../src/search.js';
import { film, linesFor, sound } from './film.js';

interface Case {
  why: string;
  /** Film time = rate * file time + shift. */
  rate?: number;
  shift?: number;
  /** Where the file has a scene that the film does not have, and its length. */
  cut?: [at: number, seconds: number];
  /** Only one line in so many. */
  every?: number;
  minutes?: number;
  /** The film that the lines were written for, when it is another one. */
  other?: number;
  /** Seconds of a stretch. */
  length?: number;
  /** Compared with so many stretches of the film, by one that may have a part of the lines only. */
  pieces?: number;
  /** Heard as a server and the plugin do, and not as a page does. */
  patient?: boolean;
  answer?: {
    rate: number;
    parts: Array<[from: number, shift: number]>;
    sure: number;
    strange: number;
  };
}

const path = new URL('../../../plugins/shared/sync-cases.json', import.meta.url);
const shared: { _: string[]; cases: Case[] } = JSON.parse(readFileSync(path, 'utf8'));
const round = (x: number) => Number(x.toFixed(6));

describe('the answers that the C# code gives too', () => {
  it.each(shared.cases)('$why', async (c) => {
    const { rate = 1, shift = 0, cut = [Number.POSITIVE_INFINITY, 0], every = 1 } = c;
    const { speech, duration } = film(c.minutes ?? 60);
    const at = (t: number) => ((t > cut[0] ? t + cut[1] : t) - shift) / rate;
    const lines = linesFor(c.other ? film(60, c.other).speech : speech)
      .filter((_, i) => i % every === 0)
      .map(([a, b]): Span => [at(a), at(b)]);
    const { length = 10 } = c;
    const some = async (pieces: number) => {
      const aligner = new Aligner(lines, true);
      for (let t = 0; t < duration; t += duration / pieces)
        aligner.add(await sound(speech, duration).hear(t, t + length));
      return aligner.place();
    };
    // Without the early answer, which only somebody who watches needs.
    const limits = { ...(c.patient ? PATIENT : LIMITS), agree: Number.POSITIVE_INFINITY, length };
    const p = await (c.pieces
      ? some(c.pieces)
      : search(lines, sound(speech, duration), undefined, limits));
    const answer = {
      rate: round(p.rate),
      parts: p.parts.map((x): [number, number] => [round(x.from), round(x.shift)]),
      sure: round(p.sure),
      strange: round(p.strange),
    };
    if (process.env.UPDATE) c.answer = answer;
    expect(answer).toEqual(c.answer);
  });
  afterAll(() => {
    if (process.env.UPDATE) writeFileSync(path, `${JSON.stringify(shared, null, 2)}\n`);
  });
});
