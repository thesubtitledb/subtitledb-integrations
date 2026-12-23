import { describe, expect, it } from 'vitest';
import { oneAtATime } from '../src/handle.js';

function harness() {
  let src = 'a';
  const ends: Array<() => void> = [];
  const seen: string[] = [];
  const run = oneAtATime(
    () => src,
    () => {
      const of = src;
      seen.push(of);
      return new Promise<string>((r) => ends.push(() => r(of)));
    },
  );
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return { run, seen, ends, tick, play: (s: string) => (src = s) };
}

describe('oneAtATime', () => {
  it('answers a duplicate call with the run under way', async () => {
    const h = harness();
    const first = h.run();
    const second = h.run();
    h.ends[0]?.();
    expect(await first).toBe('a');
    expect(await second).toBe('a');
    expect(h.seen).toEqual(['a']);
  });

  it('runs again when the source changed meanwhile, and answers with that', async () => {
    const h = harness();
    const first = h.run();
    h.play('b');
    void h.run();
    h.ends[0]?.();
    await h.tick();
    h.ends[1]?.();
    expect(await first).toBe('b');
    expect(h.seen).toEqual(['a', 'b']);
  });

  it('runs again after a run that failed', async () => {
    let n = 0;
    const run = oneAtATime(
      () => 'a',
      async () => {
        if (n++ === 0) throw new Error('once');
        return n;
      },
    );
    await expect(run()).rejects.toThrow('once');
    expect(await run()).toBe(2);
  });
});
