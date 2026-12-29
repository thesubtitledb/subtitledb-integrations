import { expect, it } from 'vitest';
import { Roll } from '../src/roll.js';

type Line = { start: number; end: number; text: string };

let clock = 0;
/** What is seen from `from` to `to`, each time it changes, with the cues there are at the time. */
function watch(cues: (now: number) => Line[], from: number, to: number, roll = new Roll()) {
  const seen: string[][] = [];
  for (let now = from; now <= to; now += 16) {
    clock += 16;
    const lines = roll.step(cues(now), now, clock, 38);
    if (lines.join('|') !== seen.at(-1)?.join('|')) seen.push(lines);
  }
  return seen;
}

const TEXT = 'Finland shares a border with Russia that is more than a thousand kilometres long';
const said = { start: 10_000, end: 16_000, text: TEXT };

it('adds words at the end as they are said, and moves none that is there', () => {
  const seen = watch(() => [said], 9000, 16_500);
  for (let i = 1; i < seen.length; i++) {
    const [before, after] = [seen[i - 1] ?? [], seen[i] ?? []];
    // The same line with a word more, or the line went up whole and a new one began.
    const longer = after.length === before.length && after.at(-1)?.startsWith(before.at(-1) ?? '');
    const up = after.length === 2 && after[0] === before.at(-1);
    expect(longer || up || !before.length, JSON.stringify([before, after])).toBe(true);
    for (const l of after) expect(l.length).toBeLessThanOrEqual(38);
  }
  expect(seen.length).toBeGreaterThan(12);
  expect(seen.at(-1)?.at(-1)?.endsWith('long')).toBe(true);
  // Half of it is there when half of it was said.
  expect(
    watch(() => [said], 9000, 13_000)
      .at(-1)
      ?.join(' '),
  ).not.toContain('thousand');
});

it('puts a word right where it is, in the last line only', () => {
  const wrong = { start: 10_000, end: 11_500, text: 'Thinlon shares a border' };
  const seen = watch((now) => [now < 12_000 ? wrong : said], 9000, 13_000).map((l) => l.join('|'));
  expect(seen).toContain('Thinlon shares a border');
  const at = seen.findIndex((l) => l.startsWith('Finland'));
  expect(seen[at]?.startsWith('Finland shares a border')).toBe(true);
});

it('says no word twice where the sentence is written again with other times', () => {
  const first = {
    start: 10_000,
    end: 14_000,
    text: 'It goes right through the middle of the city',
  };
  const text = 'And it goes right through the middle of the city. It is here';
  const again = { start: 9500, end: 15_500, text };
  const seen = watch((now) => [now < 13_800 ? first : again], 9000, 17_000);
  expect(seen.at(-1)?.join(' ')).toBe('It goes right through the middle of the city. It is here');
});

it('catches up with what is written late, leaves out what is old, and goes when it is over', () => {
  const late = watch((now) => (now < 14_000 ? [] : [said]), 9000, 17_000);
  expect(late.at(-1)?.at(-1)?.endsWith('long')).toBe(true);
  expect(watch(() => [said], 30_000, 31_000).flat()).toEqual([]);
  expect(watch(() => [said], 9000, 22_000).at(-1)).toEqual([]);
});

it('starts again where the viewer went back to', () => {
  const roll = new Roll();
  watch(() => [said], 9000, 16_000, roll);
  const seen = watch(() => [said], 10_000, 12_000, roll);
  expect(seen.at(-1)?.[0]?.startsWith('Finland')).toBe(true);
});

it('takes a text without spaces apart as well', () => {
  const text = '今日はとても良い天気ですから公園へ行って友達と一緒に遊びましょうと彼は言いました';
  const seen = watch(() => [{ start: 10_000, end: 16_000, text }], 9000, 16_500);
  expect(seen.length).toBeGreaterThan(8);
  for (const l of seen.flat()) expect(l.length).toBeLessThanOrEqual(19);
});
