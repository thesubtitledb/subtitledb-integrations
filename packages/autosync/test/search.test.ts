import { describe, expect, it } from 'vitest';
import { type Heard, type Placed, place, type Span } from '../src/align.js';
import { LIMITS, search } from '../src/search.js';
import { film, linesFor, sound } from './film.js';
import short from './short-film.json' with { type: 'json' };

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
    ['a thousandth slow', (t: number) => t * 1.001 - 3],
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

  // Where speech was heard in a real film of 11 minutes, with long scenes without a word.
  it('is as sure of a short film', async () => {
    let right = 0;
    for (let k = 0; k < 40; k++) {
      const by = (k - 19.5) / 2;
      const given = short.lines.map(([a = 0, b = 0]): Span => [a - by, b - by]);
      const p = await search(given, sound(short.speech as Span[], short.duration));
      const at = place(p, 200 - by) ?? 0;
      if (p.sure > LIMITS.enough && p.parts.length === 1 && Math.abs(at - 200) < 0.3) right++;
    }
    expect(right).toBeGreaterThan(36);
  });

  it('does not mind a film that gives far too long a time as its length', async () => {
    const given = file((t) => t - 4.2);
    const p = await search(given, sound(speech, 1e12));
    expect(p.sure).toBeGreaterThan(LIMITS.sure);
    expect(off(p, given, lines)).toBeLessThan(0.3);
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
    // Twenty films, on a machine that may be busy.
  }, 20_000);

  it('hears as much as it is told to before anything is sure', async () => {
    const given = file((t) => t - 4.2);
    const s = sound(speech, duration);
    const p = await search(given, s, undefined, { ...LIMITS, least: 16 });
    expect(off(p, given, lines)).toBeLessThan(0.3);
    expect(s.heard).toBeGreaterThanOrEqual(160);
    // A clip has less than that in it.
    const clip = film(2);
    const found = await search(linesFor(clip.speech), sound(clip.speech, 120), undefined, {
      ...LIMITS,
      least: 16,
    });
    expect(found.sure).toBeGreaterThan(LIMITS.sure);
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

  it('listens for a file as long as it needs, whatever was heard for others', async () => {
    // Twenty stretches in which nobody speaks tell nothing of this one.
    const known: Heard[] = [];
    for (let at = 0; known.length < LIMITS.most && at < duration - 10; at += 10)
      if (!speech.some(([x, y]) => x < at + 10 && y > at))
        known.push({ from: at, to: at + 10, speech: [] });
    while (known.length < LIMITS.most) known.push({ from: 0, to: 0, speech: [] });
    const s = sound(speech, duration);
    const given = file((x) => x + 3);
    const p = await search(given, { ...s, hear: s.hear, known });
    expect(p.sure).toBeGreaterThan(LIMITS.sure);
    expect(off(p, given, lines)).toBeLessThan(0.3);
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
