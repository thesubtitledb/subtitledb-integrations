import type { Cue } from '@subtitledb/core';
import { describe, expect, it } from 'vitest';
import { meeting, tighten } from '../src/pair.js';

/** Lines at times that no shift makes meet by chance, for an hour. */
function film(seed = 7): Cue[] {
  const out: Cue[] = [];
  let x = seed;
  for (let at = 5000; at < 3_600_000; ) {
    x = (x * 1103515245 + 12345) % 2147483648;
    out.push({ start: at, end: at + 1200, text: `${out.length}` });
    at += 1500 + (x % 6000);
  }
  return out;
}
const late = (cues: Cue[], by: (at: number) => number) =>
  cues.map((c) => ({ ...c, start: c.start + by(c.start), end: c.end + by(c.start) }));

describe('a second subtitle beside the first', () => {
  const first = film();

  it('loses the drift that is left', () => {
    // As one for The Matrix did: half a second late, and more towards the end.
    const drifts = late(first, (at) => 450 + (at / 3_600_000) * 300);
    expect(meeting(first, drifts)).toBeLessThan(0.2);
    const close = tighten(first, drifts);
    expect(meeting(first, close)).toBeGreaterThan(0.95);
    expect(close.map((c) => c.text)).toEqual(first.map((c) => c.text));
  });

  it('is found where only half of its lines are in the first, and one stretch has none', () => {
    const some = first.filter((c, i) => i % 2 && (c.start < 1_200_000 || c.start > 1_500_000));
    const own = late(first, () => -700);
    expect(
      meeting(
        first,
        late(some, () => 0),
      ),
    ).toBe(1);
    const close = tighten(some, own);
    expect(meeting(first, close)).toBeGreaterThan(0.95);
  });

  it('is left alone when it is right already, or when there is no telling', () => {
    expect(tighten(first, first)).toEqual(first);
    const other = film(99);
    expect(tighten(first, other)).toEqual(other);
    const few = late(first.slice(0, 6), () => 600);
    expect(tighten(first, few)).toEqual(few);
  });
});
