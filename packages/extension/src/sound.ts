/** A video's sound, for naming the film by what is said in it: read ahead as far as there is any. */
import { AudioWorker, type Spawn } from '@subtitledb/subbot';
import { RATE } from '@subtitledb/subbot/server';

export interface Heard {
  /** Where it starts, in seconds of the video. */
  at: number;
  pcm: Int16Array;
  /** Nothing comes after it. */
  last: boolean;
}

export interface Sound {
  /** `size` seconds from `at` on, or from the next place there is any. Null at the end. */
  read(at: number, size: number): Promise<Heard | null>;
  /** Which parts of the film there are by now. Null: all of it. */
  has?(): Spans | null;
  close(): void;
}

export type Spans = ReadonlyArray<readonly [number, number]>;

/** Less than this is not worth a read, and a playhead this far off is in it. */
const NEAR = 1;
const POLL_MS = 250;

/**
 * What to read next where only what the player was given is there: `size` seconds from `at` on,
 * or less where no more comes, or from the next part. `wait` while more is on its way: that is
 * so where the viewer is. Null when there is nothing after `at`.
 */
export function next(
  spans: Spans,
  at: number,
  size: number,
  playhead: number,
  duration: number,
): { at: number; size: number } | 'wait' | null {
  const on = spans.find(([a, b]) => a <= at + NEAR && b > at);
  const left = on ? on[1] - at : 0;
  // The sound may end a little before the video, and a read past it is not answered.
  if (on && (left >= size || on[1] >= duration - NEAR))
    return { at: Math.max(at, on[0]), size: Math.min(size, left) };
  const grows = ([a, b]: readonly [number, number]) => playhead >= a - NEAR && playhead <= b + NEAR;
  const here = on ?? spans.find(([, b]) => Math.abs(b - at) <= NEAR);
  if (!spans.length || (here && grows(here))) return 'wait';
  if (on && left > NEAR) return { at: Math.max(at, on[0]), size: left };
  const after = spans.find(([a]) => a > at);
  return after ? next(spans, after[0], size, playhead, duration) : null;
}

export interface Played extends Sound {
  /** Which parts of the film there are by now. Null: all of it. */
  has(): Spans | null;
  /** It is waiting for the player to be given more. */
  waits(): boolean;
}

export async function open(video: HTMLVideoElement, spawn: Spawn): Promise<Played> {
  const w = new AudioWorker(spawn, () => {});
  try {
    await w.open({ kind: 'url', url: video.currentSrc || video.src });
  } catch (err) {
    w.terminate();
    throw err;
  }
  let waits = false;
  let over = false;
  return {
    async read(from, size) {
      let what = { at: from, size };
      while (w.has) {
        const n = next(w.has, from, size, video.currentTime, video.duration);
        waits = n === 'wait';
        if (!n || over) return null;
        if (n !== 'wait') {
          what = n;
          break;
        }
        await new Promise((ok) => setTimeout(ok, POLL_MS));
      }
      const { at } = what;
      const { pcm, t0 } = await w.read(at, at + what.size);
      if (!pcm.length) return null;
      const end = t0 + pcm.length / RATE;
      const last = w.has ? end >= video.duration - NEAR : pcm.length < (size - 0.5) * RATE;
      return { at: t0, pcm, last };
    },
    has: () => w.has,
    waits: () => waits,
    close() {
      over = true;
      w.terminate();
    },
  };
}
