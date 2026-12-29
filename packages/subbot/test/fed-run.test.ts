import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerLike } from '../src/index.js';
import type { Span } from '../src/schedule.js';
import { Subbot } from '../src/subbot.js';
import { dropWarm } from '../src/warm.js';
import { pass, steppedClock } from './clock.js';
import { fakeMedia, fakeSpawn } from './fake-workers.js';

const CONFIG = {
  when: 'always',
  engine: 'subbot',
  model: 'auto',
  quality: 'fast',
  task: 'transcribe',
  device: 'auto',
  language: 'en',
} as const;

/** A run over what a player was given: a read waits for as long as a part of it is not there. */
describe('a run over what the player has', () => {
  steppedClock();
  beforeEach(() => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 8, deviceMemory: 8 });
    vi.stubGlobal('WebAssembly', { promising: () => {} });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    dropWarm();
  });

  it.each([
    [8, 0],
    [8, 100],
    [2, 100],
  ])(
    'ends on %i cores with all of it there, begun at %i s',
    async (cores, start) => {
      vi.stubGlobal('navigator', { hardwareConcurrency: cores, deviceMemory: 8 });
      const truth = Array.from({ length: 149 }, (_, i) => ({
        t0: i * 2 + 0.5,
        t1: i * 2 + 1.9,
        text: `line ${i}`,
      }));
      const msPerSec = { 'tiny-q8_0': 50, 'base-q8_0': 400, parakeet: 400 };
      const { spawn, log } = fakeSpawn({ truth, duration: 300, msPerSec, loaded: () => 300 });
      const media = fakeMedia(start, 300);
      const from = performance.now();
      let lines = 0;
      let over = false;
      const draw = (cues: unknown[]) => {
        lines = cues.length;
      };
      const config = { ...CONFIG, quality: 'balanced' } as const;
      new Subbot({ media, config }, { workerUrl: 'x', wasmUrl: 'y', spawn, draw })
        .run()
        .then(() => {
          over = true;
        });
      for (let i = 0; i < 800 && !over && log.reads.length < 1000; i++) {
        Object.assign(media, {
          currentTime: Math.min(300, start + (performance.now() - from) / 1000),
        });
        await pass(250);
      }
      expect(over).toBe(true);
      expect(lines).toBe(truth.length);
      expect(log.reads.length).toBeLessThan(100);
    },
    30_000,
  );

  it.each<[string, number, (to: number) => Span[]]>([
    ['begins just before the viewer', 100, (to) => [[99.5, to]]],
    ['begins well before the viewer', 100, (to) => [[90, to]]],
    ['begins later than the film', 0, (to) => [[1.4, to]]],
    [
      'has a hole',
      0,
      (to) =>
        to > 42
          ? [
              [0, 40],
              [42, to],
            ]
          : [[0, Math.min(to, 40)]],
    ],
  ])('writes on where it %s', async (_, start, spansTo) => {
    const truth = [];
    for (let t = 0.5; t < 298; t += 2) truth.push({ t0: t, t1: t + 1.4, text: `line at ${t}` });
    const { spawn } = fakeSpawn({ truth, duration: 300 });
    const from = performance.now();
    const at = () => Math.min(300, start + (performance.now() - from) / 1000);
    const fed = (): WorkerLike => {
      const w = spawn();
      const post = w.postMessage.bind(w);
      let audio = false;
      w.postMessage = (m, transfer) => {
        const d = m as { type: string; role?: string; t0: number; t1: number };
        if (d.type === 'init') audio = d.role === 'audio';
        if (!audio || d.type !== 'read') return post(m, transfer);
        const tell = () => {
          const spans = spansTo(Math.min(300, at() + 30));
          w.onmessage?.({ data: { type: 'has', spans } } as MessageEvent);
          const there = spans.some(([a, b]) => a <= d.t0 + 0.75 && b >= Math.min(d.t1, 299));
          if (there) post(m, transfer);
          else setTimeout(tell, 200);
        };
        setTimeout(tell, 0);
      };
      return w;
    };
    const media = fakeMedia(start, 300);
    let last = 0;
    const draw = (cues: Array<{ start: number }>) => {
      last = cues.at(-1)?.start ?? 0;
    };
    new Subbot({ media, config: CONFIG }, { workerUrl: 'x', wasmUrl: 'y', spawn: fed, draw })
      .run()
      .catch(() => {});
    for (let i = 0; i < 200; i++) {
      Object.assign(media, { currentTime: at() });
      await pass(500);
    }
    expect(last).toBeGreaterThan(at() - 4);
  });

  it.each([
    // Cores, how many seconds ahead the player loads, how late a line may be then, and how many
    // seconds somebody talks without a pause.
    [8, 12, 0, 0],
    [2, 12, 0, 0],
    [8, 2, 4, 0],
    [2, 2, 4, 0],
    [8, 2, 2.5, 20],
    [2, 2, 2.5, 20],
  ])(
    'goes on with a broadcast until that ends, on %i cores and %i s ahead, late by %f s, in talk of %i s',
    async (cores, ahead, late, talk) => {
      vi.stubGlobal('navigator', { hardwareConcurrency: cores, deviceMemory: 8 });
      const [start, end] = [5000, 5700];
      const truth = [];
      for (let t = 4900.5; t < end - 2; t += 2) {
        const pause = talk && t % (talk + 2) > 2 ? 0 : 0.6;
        truth.push({ t0: t, t1: t + 2 - pause, text: `line at ${t}` });
      }
      const msPerSec = { 'tiny-q8_0': 100, 'base-q8_0': 300, parakeet: 300 };
      const { spawn, log } = fakeSpawn({ truth, duration: end, msPerSec });
      const from = performance.now();
      const at = () => start + (performance.now() - from) / 1000;
      // It comes in pieces of two seconds.
      const edge = () => Math.min(end, 2 * Math.ceil((at() + ahead) / 2));
      const fed = (): WorkerLike => {
        const w = spawn();
        let audio = false;
        const on: WorkerLike = {
          onmessage: null,
          onerror: null,
          postMessage(m, transfer) {
            const d = m as { type: string; role?: string; t1: number };
            if (d.type === 'init') audio = d.role === 'audio';
            if (!audio || d.type !== 'read') return w.postMessage(m, transfer);
            const tell = () => {
              on.onmessage?.({ data: { type: 'has', spans: [[start - 4, edge()]] } });
              if (edge() >= Math.min(end, d.t1 - 0.25)) w.postMessage(m, transfer);
              else setTimeout(tell, 200);
            };
            setTimeout(tell, 0);
          },
          terminate: () => w.terminate(),
        };
        w.onmessage = ({ data }) => {
          const d = data as { type: string };
          const duration = edge() === end ? end : 0;
          on.onmessage?.({ data: /pcm|opened/.test(d.type) ? { ...d, duration } : d });
        };
        return on;
      };
      const media = fakeMedia(start, Number.POSITIVE_INFINITY);
      const delays = new Map<string, number>();
      let over = 0;
      const draw = (cues: Array<{ start: number; text: string }>) => {
        for (const c of cues) if (!delays.has(c.text)) delays.set(c.text, at() - c.start);
      };
      const config = { ...CONFIG, quality: 'balanced' } as const;
      const deps = { workerUrl: 'x', wasmUrl: 'y', spawn: fed, draw, live: true };
      new Subbot({ media, config }, deps).run().then(() => {
        over = at();
      });
      for (let i = 0; i < 2000 && !over; i++) {
        Object.assign(media, { currentTime: Math.min(end, at()) });
        await pass(500);
      }
      expect(over).toBeGreaterThan(end - ahead - 2);
      expect(over).toBeLessThan(end + 10);
      // Every line from where the viewer came in, and none of them late but for the first.
      const all = truth.filter((l) => l.t0 > start);
      for (const l of all) expect(delays.get(l.text), l.text).toBeDefined();
      expect(Math.max(...[...delays.values()].slice(5))).toBeLessThanOrEqual(late);
      // What is said without a pause is written while it is said, and again when there is more of it.
      const again = log.windows.filter((w, i, all) => all.some((x, j) => j > i && x.t0 === w.t0));
      if (talk && cores > 2) expect(again.length).toBeGreaterThan(20);
      // What it heard is let go of, and what came before is not asked for.
      const [kept = 0] = log.keeps.filter((k) => k.length).at(-1)?.[0] ?? [];
      expect(kept).toBeGreaterThan(end - 310);
      expect(Math.min(...log.reads.map(([a]) => a))).toBeGreaterThanOrEqual(start - 4);
    },
    30_000,
  );
});
