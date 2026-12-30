/**
 * Finds where a file belongs with as little listening as it takes: both ends of the film, more
 * in between until enough of them agree, and closer to a cut when there is one.
 */
import { Aligner, type Heard, type Placed, place, type Span } from './align.js';
import { Plan } from './plan.js';

export const LIMITS = {
  /** Seconds of a stretch. */
  length: 10,
  /** Stretches asked for together at first. After that each depends on what was heard before. */
  first: 2,
  /** Stretches before which nothing is sure. Until then they are asked for together too. */
  least: 0,
  /** The same with a cut in the film: where there is one there may be more. */
  withCuts: 0,
  /** Stretches after which it gives up, not counting those that look for a cut. */
  most: 20,
  /** As sure as this, and it stops asking where the file belongs. */
  sure: 0.97,
  /** As sure as this in the end, and the file is moved. */
  enough: 0.95,
  /** Stretches that say the same before a first word is given. */
  agree: 2,
  /** Stretches that look for the place of a cut. */
  closer: 14,
};

/**
 * Where sound costs next to nothing and nobody looks at the file before it is written: more is
 * heard, and it has to be surer. The Jellyfin plugin has the same.
 */
export const PATIENT = {
  ...LIMITS,
  first: 4,
  least: 16,
  withCuts: 40,
  most: 80,
  closer: 30,
  sure: 0.99,
  enough: 0.98,
};

/** The film, as far as the search needs it. */
export interface Sound {
  /** Its length in seconds. Asked for only when there is something to listen to. */
  duration(): Promise<number>;
  /** Where somebody speaks between two times, or as much of that as there is. */
  hear(from: number, to: number): Promise<Heard>;
  /** What was heard of it for other files, before and in the meantime. Often that is enough. */
  known?: readonly Heard[];
}

/**
 * `early` is told where the file belongs as soon as that is sure, before the rest of the film
 * is checked for cuts. What the search answers in the end has the last word.
 */
export async function search(
  lines: readonly Span[],
  sound: Sound,
  early?: (p: Placed) => void,
  { length, first, least, withCuts, most, sure, enough, agree, closer } = LIMITS,
): Promise<Placed> {
  const { known = [] } = sound;
  const aligner = new Aligner(lines);
  const had = new Set<Heard>();
  const taken: Span[] = [];
  const add = (h: Heard) => {
    had.add(h);
    aligner.add(h);
    taken.push([h.from, h.to]);
  };
  let end = 0;
  let asked = 0;
  /** Of those, the ones heard for this file: what others needed is not held against it. */
  let own = 0;
  let close = 0;
  let said: Placed | null = null;
  /** A tenth of a second is not worth moving the lines again for. */
  const last = (now: Placed) =>
    now.sure >= enough && said && alike(said, now) ? { ...now, parts: said.parts } : now;
  for (;;) {
    for (const h of known) {
      if (had.has(h)) continue;
      add(h);
      asked++;
    }
    const now = had.size ? aligner.place() : null;
    const few = asked < Math.min(now && now.parts.length > 1 ? withCuts : least, most);
    if (now && !few && now.strange >= sure) return now;
    if (now && !few && now.sure >= sure && !now.open.length) return last(now);
    if (now && !said && now.sure >= sure && now.parts.length === 1 && now.agree >= agree) {
      said = now;
      early?.(now);
    }
    end ||= await sound.duration();
    const plan = new Plan(now ? moved(lines, now) : lines, end, length);
    const next: number[] = [];
    while (next.length < (now && !few ? 1 : first)) {
      let from: number | null = null;
      if (!now || few || now.sure < sure) {
        if (own < most) {
          from = plan.stretch(asked++, taken);
          own++;
        }
      } else if (close++ < closer) {
        for (const at of now.open) from ??= plan.pick(at, taken);
      }
      if (from === null) break;
      taken.push([from, from + length]);
      next.push(from);
    }
    if (!next.length) return last(now ?? aligner.place());
    try {
      await Promise.all(
        next.map(async (from) => add(await sound.hear(from, Math.min(from + length, end)))),
      );
    } catch (e) {
      // The sound is gone, and what was said before that stands.
      if (said) return said;
      throw e;
    }
  }
}

const alike = (a: Placed, b: Placed) =>
  a.rate === b.rate &&
  b.parts.length === 1 &&
  Math.abs((a.parts[0]?.shift ?? 0) - (b.parts[0]?.shift ?? 0)) < 0.15;

type Where = Pick<Placed, 'rate' | 'parts'>;

/**
 * A line where `p` puts it on the film. Null in a scene that this film does not have, or when
 * it is over before the film starts.
 */
export function put(p: Where, [start, end]: Span): Span | null {
  const at = place(p, start);
  const over = (at ?? 0) + p.rate * (end - start);
  return at !== null && over > 0 ? [at, over] : null;
}

/** The lines where `p` puts them on the film. */
export const moved = (lines: readonly Span[], p: Where): Span[] =>
  lines.flatMap((line) => {
    const at = put(p, line);
    return at ? [at] : [];
  });
