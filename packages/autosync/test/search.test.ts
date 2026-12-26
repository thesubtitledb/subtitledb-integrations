import { describe, expect, it } from 'vitest';
import { type Heard, type Placed, place, type Span } from '../src/align.js';
import { LIMITS, type Sound, search } from '../src/search.js';
import { film, linesFor } from './film.js';

/** Hears what is said in `speech`, and keeps count. */
function sound(speech: readonly Span[], duration: number): Sound & { heard: number } {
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

const { speech, duration } = film(60);
const lines = linesFor(speech);
/** The lines as a file has them in which a line for the film's `t` stands at `at(t)`. */
const file = (at: (t: number) => number): Span[] => lines.map(([a, b]) => [at(a), at(b)]);

/** How far the worst of nine lines in ten is from where it belongs. */
function off(p: Placed, given: readonly Span[], right: readonly Span[]): number {
  const errors = given.map(([a], i) =>
    Math.abs((place(p, a) ?? Number.POSITIVE_INFINITY) - (right[i] as Span)[0]),
  );
  return errors.sort((a, b) => a - b)[Math.floor(errors.length * 0.9)] as number;
}

describe('where a file belongs on the film', () => {
  it.each([
    ['on time', (t: number) => t],
    ['seconds early', (t: number) => t - 4.2],
    ['minutes late', (t: number) => t + 97],
    ['made for 25 pictures a second', (t: number) => (t * 23.976) / 25],
    ['made for 23.976 pictures a second, and late', (t: number) => (t * 25) / 23.976 + 6],
  ])('%s', async (_, at) => {
    const s = sound(speech, duration);
    const given = file(at);
    const p = await search(given, s);
    expect(p.sure).toBeGreaterThan(LIMITS.sure);
    expect(p.parts).toHaveLength(1);
    expect(off(p, given, lines)).toBeLessThan(0.3);
    // A few percent of the film, not the film.
    expect(s.heard).toBeLessThanOrEqual(200);
  });

  it('with a scene that this film does not have, whose lines have no place on it', async () => {
    const [cut, gap] = [1800, 45];
    const given = file((t) => (t > cut ? t + gap : t));
    const p = await search(given, sound(speech, duration));
    expect(p.sure).toBeGreaterThan(LIMITS.sure);
    expect(p.parts).toHaveLength(2);
    expect(off(p, given, lines)).toBeLessThan(0.3);
    expect(place(p, cut + gap / 2)).toBeNull();
  });

  it('says so of another film, and is not sure where nobody speaks', async () => {
    const other = film(60, 9);
    const p = await search(lines, sound(other.speech, duration));
    expect(p.strange).toBeGreaterThan(LIMITS.sure);
    const silent = await search(lines, sound([], duration));
    expect(silent.sure).toBeLessThan(LIMITS.sure);
    expect(silent.strange).toBeLessThan(LIMITS.sure);
  });

  it('does not take luck for a match in a file of a few lines', async () => {
    let wrong = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const signs = linesFor(film(60, seed + 10).speech).filter((_, i) => i % (20 + seed) === 0);
      if ((await search(signs, sound(speech, duration))).sure > LIMITS.enough) wrong++;
    }
    expect(wrong).toBeLessThan(2);
    // And finds the place of one that belongs to the film, whether it is early or late.
    for (const by of [-9, 9]) {
      const some = lines.filter((_, i) => i % 25 === 0);
      const given = some.map(([a, b]): Span => [a + by, b + by]);
      const p = await search(given, sound(speech, duration), undefined, { ...LIMITS, length: 30 });
      expect(off(p, given, some)).toBeLessThan(0.3);
    }
  });

  it('gives the place early, once, and looks for cuts after that', async () => {
    const s = sound(speech, duration);
    const given = file((t) => t - 4.2);
    const early: Array<{ off: number; heard: number }> = [];
    await search(given, s, (p) => early.push({ off: off(p, given, lines), heard: s.heard }));
    expect(early).toHaveLength(1);
    expect(early[0]?.off).toBeLessThan(0.3);
    expect(early[0]?.heard).toBeLessThan(s.heard);
    // It stands when there is no more sound after that.
    const { heard } = early[0] as { heard: number };
    const lost = sound(speech, duration);
    const hear = (from: number, to: number) =>
      lost.heard < heard ? lost.hear(from, to) : Promise.reject(new Error('gone'));
    const p = await search(given, { ...lost, hear }, () => {});
    expect(off(p, given, lines)).toBeLessThan(0.3);
    await expect(search(given, { ...lost, hear })).rejects.toThrow('gone');
  });

  it('needs no sound for the next file when enough of the film was heard', async () => {
    const s = sound(speech, duration);
    const known: Heard[] = [];
    const hear = async (from: number, to: number) => {
      const heard = await s.hear(from, to);
      known.push(heard);
      return heard;
    };
    await search(
      file((t) => t - 4.2),
      { ...s, hear },
    );
    const before = s.heard;
    const given = file((t) => t + 12);
    const p = await search(given, { ...s, known });
    expect(off(p, given, lines)).toBeLessThan(0.3);
    expect(s.heard).toBe(before);
  });
});
