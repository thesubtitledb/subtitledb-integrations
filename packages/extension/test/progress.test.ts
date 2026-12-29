import { readFileSync } from 'node:fs';
import { beforeAll, expect, it } from 'vitest';
import { useMessages } from '../src/i18n.js';
import { marks, progressOf } from '../src/progress.js';
import type { AiStatus } from '../src/shared.js';

beforeAll(() =>
  useMessages(
    'en',
    JSON.parse(readFileSync(new URL('../static/locales/en.json', import.meta.url), 'utf8')),
  ),
);

const said = { words: 9, said: [], language: 'en' };
const live: AiStatus = { phase: 'live', covered: 50, duration: 200, ...said };
const labels = (s: AiStatus) => progressOf(s)?.rows.map((r) => `${r.label} ${r.value}`);

it('tells how far each model is, how soon the first line came, and how fast it goes', () => {
  const s: AiStatus = {
    ...live,
    heard: [
      [
        [0, 40],
        [60, 70],
      ],
      [[0, 20]],
    ],
    firstMs: 420,
    speed: 8.94,
  };
  expect(labels(s)).toEqual([
    'Small model 25%',
    'Larger model 10%',
    'First line after 0.4 s',
    'Speed 8.9×',
    'Language English',
  ]);
  expect(progressOf(s)?.rows[0]?.part).toBe(0.25);
  expect(progressOf(s)?.strip).toEqual([
    [
      [0, 0.2],
      [0.3, 0.35],
    ],
    [[0, 0.1]],
  ]);
});

it('leaves out what is not known', () => {
  // One model, and a player that is fed as it plays.
  expect(labels({ ...live, heard: [[[0, 50]]] })).toEqual(['AI model 25%', 'Language English']);
  // Without a length there is no telling how far it is.
  const endless: AiStatus = { ...live, duration: Number.POSITIVE_INFINITY, heard: [[[0, 50]]] };
  expect(labels(endless)).toEqual(['Listening 0:50', 'Language English']);
  expect(progressOf(endless)?.strip).toEqual([]);
  expect(progressOf({ phase: 'syncing' })).toBeNull();
  // Between two steps it is there all the same, for who has it open.
  expect(labels({ phase: 'listening' })).toEqual(['AI model Starting']);
  expect(progressOf({ phase: 'idle' })).toBeNull();
});

it('tells how far a download is, and how far a film was listened to for its name', () => {
  const load: AiStatus = {
    phase: 'loading',
    step: 'model',
    loaded: 11e6,
    total: 44e6,
    quality: 'fast',
  };
  expect(progressOf(load)?.rows).toEqual([
    { label: 'AI model', value: '11 MB / 44 MB', part: 0.25 },
  ]);
  const hearing: AiStatus = {
    phase: 'hearing',
    find: true,
    heard: 60,
    limit: 600,
    asked: 2,
    tries: 8,
    doing: 'hear',
    ...said,
    model: null,
  };
  expect(labels(hearing)).toEqual([
    'Listening 1:00 / 10:00',
    'Searching SubtitleDB 2 / 8',
    'Language English',
  ]);
});

it('marks where somebody speaks, and lines close together as one', () => {
  const cue = (start: number, end: number) => ({ start: start * 1000, end: end * 1000, text: 'x' });
  expect(marks([cue(0, 10), cue(10.5, 20), cue(100, 110)], 200)).toEqual([
    [0, 0.1],
    [0.5, 0.55],
  ]);
  expect(marks([cue(0, 10)], Number.NaN)).toEqual([]);
});
