/**
 * A clock that moves only when a test steps it, one timer at a time: a run of minutes takes
 * no longer than its code does, and how busy the machine is changes nothing.
 */
import { afterEach, beforeEach, expect, vi } from 'vitest';

export function steppedClock(): void {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

/** To the next timer, and all that comes of it at once. */
async function step(): Promise<void> {
  await vi.advanceTimersToNextTimerAsync();
  await vi.advanceTimersByTimeAsync(0);
}

/** What `p` comes to, with the clock stepped until it does. */
export async function settle<T>(p: Promise<T>): Promise<T> {
  let over = false;
  const end = () => {
    over = true;
  };
  p.then(end, end);
  for (let i = 0; i < 1e6 && !over; i++) await step();
  return p;
}

/** Steps the clock until `ok`. */
export async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 1e5 && !ok(); i++) await step();
  expect(ok()).toBe(true);
}

/** Lets this much time go by. */
export async function pass(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}
