import type { ResolvedTranscribe, TranscribeRequest } from '@subtitledb/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TrackRenderer } from '../src/render.js';
import { Intervals, POOL_LEAD, SEAM } from '../src/schedule.js';
import { Subbot, type SubbotState } from '../src/subbot.js';
import { dropWarm, warmUp } from '../src/warm.js';
import { LOAD_MS } from '../src/workers.js';
import { pass, settle, steppedClock, until } from './clock.js';
import {
  type FakeLog,
  type FakeOptions,
  fakeMedia,
  fakeSpawn,
  type Truth,
} from './fake-workers.js';

const DEPS = {
  workerUrl: 'https://cdn.test/v/1/w.js',
  wasmUrl: 'https://cdn.test/v/1/subbot.wasm',
};

/** One line every two seconds for `duration` seconds. */
function lines(duration: number): Truth[] {
  const out: Truth[] = [];
  for (let t = 0.5; t + 1.5 < duration; t += 2)
    out.push({ t0: t, t1: t + 1.4, text: `line at ${t}` });
  return out;
}

/** A line every so many seconds. */
function sparse(from: number, to: number, every: number): Truth[] {
  return lines(to).filter(({ t0 }) => t0 > from && t0 % every === 0.5);
}

/** Lines and pauses of all lengths, as people talk. */
function talk(duration: number): Truth[] {
  const out: Truth[] = [];
  let seed = 7;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let t = 0.4, i = 0; ; i++) {
    const len = 0.7 + 2.6 * rnd();
    if (t + len > duration - 0.4) return out;
    out.push({ t0: t, t1: t + len, text: `line ${i} said` });
    t += len + (rnd() < 0.2 ? 3 : 0.25 + 0.9 * rnd());
  }
}

function config(over: Partial<ResolvedTranscribe> = {}): ResolvedTranscribe {
  return {
    when: 'always',
    engine: 'subbot',
    model: 'auto',
    quality: 'fast',
    task: 'transcribe',
    device: 'auto',
    language: 'auto',
    ...over,
  };
}

function start(
  fake: FakeOptions,
  over: Partial<ResolvedTranscribe> = {},
  playhead = 0,
  controls = false,
  player?: unknown,
) {
  const { spawn, log } = fakeSpawn(fake);
  const media = fakeMedia(playhead, fake.untold ? Number.POSITIVE_INFINITY : fake.duration, {
    controls,
  });
  const states: SubbotState[] = [];
  const req: TranscribeRequest = {
    media,
    config: config({ onState: (s) => states.push(s), ...over }),
    ...(player ? { player } : {}),
  };
  const bot = new Subbot(req, { ...DEPS, spawn });
  return { bot, log, media, states, run: bot.run() };
}

/** The browser's cue class: with it the renderer writes to a text track, not an overlay. */
function stubCue(): void {
  vi.stubGlobal(
    'VTTCue',
    class {
      constructor(
        readonly startTime: number,
        readonly endTime: number,
        readonly text: string,
      ) {}
    },
  );
}

/** Whether a window can be interrupted. Which Node runs this does not say. */
const interrupts = (can: boolean) =>
  vi.stubGlobal('WebAssembly', can ? { promising: () => {} } : {});

steppedClock();
beforeEach(() => {
  vi.stubGlobal('navigator', { hardwareConcurrency: 8, deviceMemory: 8 });
  interrupts(true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  dropWarm();
});

describe('a player that loads only just ahead', () => {
  it('has its lines written before they are said', async () => {
    const from = performance.now();
    const at = () => (performance.now() - from) / 1000;
    const { log, run, media } = start({
      truth: lines(60),
      duration: 60,
      loaded: () => at() + 6,
    });
    /** How long before the viewer is there each window was begun. */
    const early: number[] = [];
    const timer = setInterval(() => {
      media.currentTime = Math.min(60, at());
      for (const w of log.windows.slice(early.length)) early.push(w.t0 - at());
    }, 50);
    await settle(run);
    clearInterval(timer);
    // The first ones are for a viewer who waits.
    expect(early.length).toBeGreaterThan(8);
    expect(Math.min(...early.slice(3))).toBeGreaterThan(0.5);
  });
});

describe('the first cue', () => {
  it('comes from the one phrase at the playhead, before anything else is transcribed', async () => {
    const { log, run, states } = start({ truth: lines(120), duration: 120 }, {}, 10);
    await settle(run);
    // The line from 10.5 to 11.9 and the quiet round it, not the next one at 12.5.
    const first = log.windows[0];
    expect(first?.t0).toBeGreaterThanOrEqual(10);
    expect(first?.t0).toBeLessThanOrEqual(10.5);
    expect(first?.t1).toBeGreaterThanOrEqual(11.9);
    expect(first?.t1).toBeLessThanOrEqual(12.5);
    // With a lead the windows are whole ones, which read better.
    const later = log.windows.slice(2, 5).map((w) => w.t1 - w.t0);
    expect(Math.min(...later)).toBeGreaterThan(8);
    expect(states.map((s) => s.state)).toContain('listening');
    expect(states[0]?.state).toBe('loading');
    // What is told of the download only grows, whichever file begins.
    const shares = states.flatMap((s) =>
      s.state === 'loading' && s.step !== 'audio' ? [s.loaded / s.total] : [],
    );
    expect(shares.length).toBeGreaterThan(2);
    expect(shares).toEqual([...shares].sort((a, b) => a - b));
  });

  it('tells no share of a model whose size nobody knows, rather than one that falls back', async () => {
    const { run, states } = start(
      { truth: lines(20), duration: 20 },
      { model: 'https://x.test/m/ggml-own.bin' },
    );
    await settle(run);
    const told = states.flatMap((s) =>
      s.state === 'loading' && s.step !== 'audio' ? [[s.loaded, s.total] as const] : [],
    );
    expect(told[0]?.[1]).toBe(0);
    const shares = told.filter(([, of]) => of).map(([n, of]) => n / of);
    expect(shares).toEqual([...shares].sort((a, b) => a - b));
  });

  it('comes from where the viewer is once the model is in, not where they were', async () => {
    const { log, media, run } = start({
      truth: lines(80),
      duration: 80,
      loadMs: { 'tiny-q8_0': 80 },
    });
    await until(() => log.reads.length === 1);
    media.seek(50);
    await until(() => log.windows.length > 0);
    expect(log.windows[0]?.t0).toBeGreaterThanOrEqual(50);
    expect(log.windows[0]?.t0).toBeLessThanOrEqual(50.5);
    await settle(run);
  });

  // Within what was read by then, and past it.
  for (const at of [4, 24])
    it(`is of what is on screen when the model took a while and the film played on to ${at} s`, async () => {
      const { log, media, run } = start({
        truth: lines(80),
        duration: 80,
        loadMs: { 'tiny-q8_0': 60 },
      });
      await until(() => log.reads.length === 1);
      (media as { currentTime: number }).currentTime = at;
      await until(() => log.windows.length > 0);
      const first = log.windows[0] ?? { t0: 0, t1: 0 };
      expect(first.t0).toBeGreaterThan(at - 1.5);
      expect(first.t0).toBeLessThanOrEqual(at + 0.5);
      expect(first.t1).toBeGreaterThan(at + 0.5);
      // What was passed over is still transcribed, for the file.
      const { text } = await settle(run);
      expect(text).toContain('line at 0.5');
    });

  it('waits for the model alone: its words are found and cut while that comes in', async () => {
    const from = performance.now();
    const { log, states, run } = start({
      truth: lines(80).filter((l) => l.t0 > 9),
      duration: 80,
      loadMs: { 'tiny-q8_0': 5000 },
      readMs: () => 100,
      listenMs: 300,
    });
    await until(() => log.windows.length > 0);
    expect(performance.now() - from).toBe(5000);
    expect(log.windows[0]?.t0).toBeGreaterThan(10);
    expect(log.windows[0]?.t0).toBeLessThanOrEqual(10.5);
    // The silence it went through is no news with the model still on its way.
    expect(states.map((x) => x.state)).not.toContain('live');
    await settle(run);
  });

  it('was listened to while the model came in, and again further on when the film played on', async () => {
    const { log, media, run } = start({
      truth: lines(80),
      duration: 80,
      loadMs: { 'tiny-q8_0': 5000 },
    });
    await until(() => log.heard.length === 1);
    (media as { currentTime: number }).currentTime = 6;
    await until(() => log.windows.length > 0);
    expect(log.heard).toHaveLength(2);
    expect(log.windows[0]?.t0).toBe(log.heard[1]);
    expect(log.heard[1]).toBeGreaterThan(4.5);
    await settle(run);
  });

  it('is of the phrase a paused film stands in, however soon that ends', async () => {
    for (let at = 10; at < 12; at += 0.1) {
      const from = performance.now();
      const { log, media, run } = start(
        { truth: lines(30), duration: 30, earlyMs: 2000, loadMs: { 'tiny-q8_0': 4000 } },
        {},
        at,
      );
      await until(() => log.windows.length > 0);
      expect(performance.now() - from).toBeLessThan(2100);
      expect(log.heard).toHaveLength(1);
      media.play('https://x.test/b.mp4');
      await expect(settle(run)).rejects.toMatchObject({ code: 'aborted' });
    }
  });

  it('in English does not wait for the last words of the model, and is written again with them', async () => {
    stubCue();
    const from = performance.now();
    const go = (language: string) =>
      start(
        { truth: lines(30), duration: 30, earlyMs: 2000, loadMs: { 'tiny-q8_0': 3000 } },
        { language },
      );
    const { log, media, states, run } = go('en');
    const shown = () => [...(media.textTracks[0]?.cues ?? [])].map((c) => (c as VTTCue).text);
    await until(() => shown().length > 0);
    expect(performance.now() - from).toBeLessThan(2100);
    expect(shown()[0]).toBe('line at 0.5 or so');
    // What is told is the download, until it is all in.
    expect(states.map((s) => s.state)).not.toContain('live');
    const { text } = await settle(run);
    expect(text).not.toContain('or so');
    expect(log.windows.filter((w) => w.t0 < 1)).toHaveLength(2);
    // Any other language takes all of them.
    const later = performance.now();
    const de = go('de');
    await until(() => de.log.windows.length > 0);
    expect(performance.now() - later).toBeGreaterThanOrEqual(3000);
    await settle(de.run);
  });

  it('is written again when the last words came in while it was written', async () => {
    const { log, run } = start({
      truth: lines(30),
      duration: 30,
      earlyMs: 2000,
      loadMs: { 'tiny-q8_0': 2100 },
      msPerSec: { 'tiny-q8_0': 100 },
    });
    const { text } = await settle(run);
    expect(text).not.toContain('or so');
    expect(log.windows.filter((w) => w.t0 < 1)).toHaveLength(2);
  });

  it('is on screen before the second window is written', async () => {
    const seen: Array<{ cue: number; windows: number }> = [];
    const { bot, log, run } = start({
      truth: lines(30),
      duration: 30,
      msPerSec: { 'tiny-q8_0': 20 },
    });
    const tick = setInterval(() => {
      if (bot.timeToFirstCue !== null && seen.length === 0)
        seen.push({
          cue: bot.timeToFirstCue,
          windows: log.windows.filter((w) => w.done).length,
        });
    }, 1);
    await settle(run);
    clearInterval(tick);
    expect(seen[0]?.windows).toBe(1);
  });
});

describe('the live tier', () => {
  it.each([true, false])(
    'reads the next window while one is written, and listens to it if it can: %s',
    async (can) => {
      interrupts(can);
      const { log, run } = start({
        truth: lines(200),
        duration: 200,
        msPerSec: { 'tiny-q8_0': 10 },
        readMs: () => 60,
        listenMs: 20,
      });
      const waits: number[] = [];
      let free = 0;
      let given = 0;
      const tick = setInterval(() => {
        const done = log.windows.filter((w) => w.done).length;
        if (log.windows.length > given) {
          given = log.windows.length;
          if (free) waits.push(performance.now() - free);
        }
        free = done === given && given ? free || performance.now() : 0;
      }, 1);
      await settle(run);
      clearInterval(tick);
      // The first one is written in no time at all.
      const later = waits.slice(1);
      expect(later.length).toBeGreaterThan(8);
      if (can) return expect(Math.max(...later)).toBeLessThan(15);
      expect(Math.min(...later)).toBeGreaterThan(18);
      expect(Math.max(...later)).toBeLessThan(40);
    },
  );

  it.each([
    // The small model's place goes to one more of them, where that one is stopped.
    [true, 4],
    [false, 3],
  ])(
    'keeps every worker of the pool at work, whether windows can be interrupted or not: %s',
    async (can, workers) => {
      interrupts(can);
      vi.stubGlobal('navigator', { hardwareConcurrency: 12, deviceMemory: 16 });
      const { log, run } = start(
        {
          truth: lines(150),
          duration: 150,
          listenMs: 5,
          msPerSec: { 'tiny-q8_0': 1, parakeet: 40 },
        },
        { quality: 'balanced' },
      );
      let most = 0;
      const tick = setInterval(() => {
        const at = log.windows.filter((w) => w.model === 'parakeet' && !w.done);
        most = Math.max(most, at.length);
      }, 1);
      await settle(run);
      clearInterval(tick);
      expect(most).toBe(workers);
    },
  );

  it('keeps to the playhead while the quality tier works on the same seconds', async () => {
    const { run, log } = start(
      { truth: lines(60), duration: 60, msPerSec: { 'tiny-q8_0': 5, parakeet: 50 } },
      { quality: 'balanced' },
    );
    await settle(run);
    const live = log.windows.filter((w) => w.model === 'tiny-q8_0');
    // Straight on from where the last one was cut: not past the pool's windows.
    for (let i = 1; i < live.length; i++) {
      const gap = (live[i]?.t0 ?? 0) - (live[i - 1]?.t1 ?? 0);
      expect(gap).toBeGreaterThanOrEqual(-0.01);
      expect(gap).toBeLessThan(0.6);
    }
  });

  it('hears every line whole and once, whatever the pauses', async () => {
    const truth = talk(120);
    const { run, log } = start({ truth, duration: 120 });
    const { text } = await settle(run);
    for (const l of truth) {
      const over = log.windows.filter((w) => w.t0 < l.t1 - 0.05 && w.t1 > l.t0 + 0.05);
      expect(over, l.text).toHaveLength(1);
      expect(over[0]?.t0).toBeLessThanOrEqual(l.t0);
      expect(over[0]?.t1).toBeGreaterThanOrEqual(l.t1);
      expect(text).toContain(l.text);
    }
  });

  it('leaves nothing out of a speech without a pause', async () => {
    const truth = [{ t0: 1, t1: 59, text: 'on and on' }];
    const { run, log } = start({ truth, duration: 60 });
    await settle(run);
    let at = 1;
    for (const w of log.windows) {
      expect(w.t0).toBeLessThanOrEqual(at + 0.01);
      at = w.t1;
    }
    expect(at).toBeGreaterThanOrEqual(59);
  });

  it('hears in another window what the model had no room for', async () => {
    const truth = lines(60);
    const { run, log } = start({ truth, duration: 60, room: 3 });
    const { text } = await settle(run);
    for (const l of truth) expect(text).toContain(l.text);
    // And not over and over: three lines a window.
    expect(log.windows.length).toBeLessThan(truth.length / 2);
  });

  it('hears a window again in two halves when nothing came of it', async () => {
    const truth = talk(120);
    // Lost in whatever is longer than six seconds.
    const { run, log } = start({
      truth,
      duration: 120,
      bad: (_model, t0, t1) => t1 - t0 > 6 && 'lost',
    });
    const { text } = await settle(run);
    for (const l of truth) expect(text).toContain(l.text);
    // Cut in a pause: no line is in two of the windows that worked.
    const worked = log.windows.filter((w) => w.t1 - w.t0 <= 6);
    for (const l of truth)
      expect(worked.filter((w) => w.t0 < l.t1 - 0.05 && w.t1 > l.t0 + 0.05)).toHaveLength(1);
  });

  it('is done with a stretch the model never makes anything of', async () => {
    const truth = lines(60);
    const { run, log } = start({
      truth,
      duration: 60,
      bad: (_model, t0, t1) => t0 < 40 && t1 > 20 && 'lost',
    });
    const { text } = await settle(run);
    expect(text).toContain('line at 2.5');
    expect(text).toContain('line at 56.5');
    // The halves of a window cost as much as it did, and theirs again: no more than that.
    const spent = log.windows.reduce((n, w) => n + w.t1 - w.t0, 0);
    expect(spent).toBeLessThan(60 + 3 * 45);
  });

  it('leaves the network and the cores to the live tier until that has a lead', async () => {
    const { run, log } = start(
      { truth: lines(100), duration: 100, suffix: { parakeet: ' better' } },
      { quality: 'balanced' },
      20,
    );
    await settle(run);
    const first = log.windows.findIndex((w) => w.model === 'parakeet');
    const lead = Math.max(...log.windows.slice(0, first).map((w) => w.t1)) - 20;
    expect(lead).toBeGreaterThan(POOL_LEAD - 1);
    // And then starts with what the viewer sees next.
    expect(log.windows[first]?.t0).toBeLessThanOrEqual(20.5);
    expect(log.windows[first]?.t0).toBeGreaterThanOrEqual(18);
  });

  it('fetches the small model before the bigger one, however long nobody speaks at first', async () => {
    const { run, log } = start(
      {
        truth: lines(100).filter((l) => l.t0 > 70),
        duration: 100,
        loadMs: { 'tiny-q8_0': 5000 },
      },
      { quality: 'balanced' },
    );
    await pass(4900);
    expect(log.listens.length).toBeGreaterThan(5);
    // The small one's worker and the audio's.
    expect(log.spawned).toBe(2);
    await settle(run);
    expect(log.spawned).toBeGreaterThan(2);
  });
});

describe('with a lead', () => {
  it.each(['fast', 'balanced'] as const)(
    'reads no more than that of a film nobody has watched yet, and all of it in the end: %s',
    async (quality) => {
      const truth = lines(200);
      const { spawn, log } = fakeSpawn({ truth, duration: 200 });
      const media = fakeMedia(0, 200);
      const run = new Subbot(
        { media, config: config({ quality }) },
        { ...DEPS, spawn, lead: 60 },
      ).run();
      const far = () => Math.max(0, ...log.reads.map((r) => r[1]));
      await until(() => far() > 55);
      await pass(20_000);
      expect(far()).toBeLessThan(80);
      const { spawned } = log;
      for (let t = 1; t <= 200; t++) {
        (media as { currentTime: number }).currentTime = t;
        await pass(1000);
        expect(far()).toBeLessThan(t + 80);
      }
      // Waiting for the viewer is no reason to start a model again.
      expect(log.spawned).toBeLessThanOrEqual(spawned + 1);
      const { text } = await settle(run);
      for (const l of truth) expect(text).toContain(l.text);
    },
  );

  it('leaves out what the viewer skipped', async () => {
    const ac = new AbortController();
    const { spawn, log } = fakeSpawn({ truth: lines(400), duration: 400 });
    const media = fakeMedia(200, 400);
    const run = new Subbot(
      { media, config: config(), signal: ac.signal },
      { ...DEPS, spawn, lead: 60 },
    ).run();
    await until(() => log.reads.some((r) => r[1] > 255));
    await pass(20_000);
    expect(Math.min(...log.reads.map((r) => r[0]))).toBeGreaterThan(190);
    ac.abort();
    await expect(settle(run)).rejects.toMatchObject({ code: 'aborted' });
  });
});

describe('the whole file', () => {
  it('takes over the worker warmed before the click, and only asks it for the model', async () => {
    const fake = { truth: lines(10), duration: 10 };
    const { spawn, log } = fakeSpawn(fake);
    const assets = {
      wasmUrl: DEPS.wasmUrl,
      modelUrl: 'https://m.test/ggml-tiny-q8_0.bin',
      cacheName: 'subtitledb-subbot',
    };
    // No Cache API here, so the warm worker is the engine alone, as on a first visit.
    expect(await warmUp(spawn, assets)).toBe(false);
    expect(log.spawned).toBe(1);
    expect(log.loads).toBe(0);
    const states: SubbotState[] = [];
    const bot = new Subbot(
      {
        media: fakeMedia(0, 10),
        config: config({
          quality: 'fast',
          models: 'https://m.test/',
          onState: (s) => states.push(s),
        }),
      },
      { ...DEPS, spawn },
    );
    await settle(bot.run());
    // The audio worker is the only new one; the live worker was the warm one, loaded on take-over.
    expect(log.spawned).toBe(2);
    expect(log.loads).toBe(1);
    expect(states.at(-1)?.state).toBe('complete');
  });

  it('has the model in as well where the host says that it is on this device', async () => {
    const { spawn, log } = fakeSpawn({ truth: lines(20), duration: 20 });
    const assets = { wasmUrl: 'w', modelUrl: 'm', cacheName: 'mine' };
    const asked: string[] = [];
    const kept = async (url: string, cache?: string) => {
      asked.push(`${cache} ${url}`);
      return true;
    };
    expect(await settle(warmUp(spawn, assets, kept))).toBe(true);
    expect(asked).toEqual(['mine m']);
    expect(log.loads).toBe(1);
    dropWarm();
  });

  it('starts no warm worker while a run is on', async () => {
    const { spawn, log } = fakeSpawn({ truth: lines(20), duration: 20 });
    const assets = { wasmUrl: 'w', modelUrl: 'm', cacheName: 'c' };
    const run = new Subbot({ media: fakeMedia(0, 20), config: config() }, { ...DEPS, spawn }).run();
    expect(await warmUp(spawn, assets)).toBeNull();
    await settle(run);
    expect(log.spawned).toBe(2);
    expect(await warmUp(spawn, assets)).toBe(false);
    expect(log.spawned).toBe(3);
  });

  it('is covered and handed back as WebVTT with every line, in order', async () => {
    const truth = lines(40);
    const { run, states } = start({ truth, duration: 40 }, {}, 20);
    const { text, format } = await settle(run);
    expect(format).toBe('vtt');
    expect(text.startsWith('WEBVTT')).toBe(true);
    for (const l of truth) expect(text).toContain(l.text);
    const times = [...text.matchAll(/^(\d\d:\d\d:\d\d\.\d{3}) --> /gm)].map((m) => m[1]);
    expect(times).toEqual([...times].sort());
    expect(states.at(-1)).toEqual({ state: 'complete', cues: truth.length });
  });

  it.each([23, 0])(
    'keeps the first line of a window that is met from behind, from %i s on',
    async (at) => {
      // Talk without a pause: the larger model, or a seek, comes in the middle of a sentence,
      // and what is before that is heard last, up to there.
      const truth = Array.from({ length: 12 }, (_, i) => ({
        t0: 5 * i,
        t1: 5 * i + 5,
        text: `sentence ${i} takes all of its five seconds to say`,
      }));
      const { log, media, run } = start(
        { truth, duration: 60, rests: true },
        { quality: at ? 'balanced' : 'fast' },
        at,
      );
      if (!at) {
        await until(() => log.windows.length > 0);
        media.seek(38);
      }
      const { text } = await settle(run);
      const sec = (t = '') => t.split(':').reduce((n, x) => 60 * n + Number(x), 0);
      const on = [...text.matchAll(/^(\S+) --> (\S+)/gm)].map((m) => [sec(m[1]), sec(m[2])]);
      const silent = on.map(([from], i) => (from ?? 0) - (on[i - 1]?.[1] ?? 0));
      expect(Math.max(...silent, 60 - (on.at(-1)?.[1] ?? 0))).toBeLessThan(1);
    },
  );

  it('goes on to the end of the sound when the playlist lists less', async () => {
    const { run } = start({ truth: lines(40), duration: 40, listed: 36 });
    const { text } = await settle(run);
    expect(text.match(/-->/g)).toHaveLength(lines(40).length);
  });

  it('is re-done by the quality tier, whose lines replace the live ones', async () => {
    const notice = vi.spyOn(TrackRenderer.prototype, 'status');
    const truth = lines(30);
    const { run, log, states } = start(
      { truth, duration: 30, suffix: { 'tiny-q8_0': ' [live]', parakeet: ' [quality]' } },
      { quality: 'balanced' },
    );
    const { text } = await settle(run);
    expect(text).toContain('[quality]');
    expect(text).not.toContain('[live]');
    const models = new Set(log.windows.map((w) => w.model));
    expect(models).toEqual(new Set(['tiny-q8_0', 'parakeet']));
    // Where each has been, for a page that shows it.
    const live = states.flatMap((s) => (s.state === 'live' ? [s] : []));
    const sum = (at: Array<[number, number]> = []) => at.reduce((n, [a, b]) => n + b - a, 0);
    for (const s of live) expect(sum(s.heard[0])).toBeCloseTo(s.covered, 3);
    expect(live[0]?.heard[1]).toEqual([]);
    expect(live.at(-1)?.heard).toEqual([[[0, 30]], [[0, 30]]]);
    // And the notice counts both: it moves with the first lines, and is at half where only
    // the live tier is through.
    const said = notice.mock.calls.flatMap(([word, n]) =>
      word === 'Transcribing' ? [n ?? 0] : [],
    );
    notice.mockRestore();
    const of = (s: (typeof live)[number]) => (sum(s.heard[0]) + sum(s.heard[1])) / 60;
    expect(said).toEqual(live.map((s) => Math.min(0.99, of(s))));
    expect(said[0]).toBeGreaterThan(0);
    // The pool starts after the first live window, never before.
    expect(log.windows[0]?.model).toBe('tiny-q8_0');
  });

  it.each([
    ['en', 'parakeet'],
    ['de', 'base-q8_0'],
  ])('is re-done in the language it is in, %s, by %s and no other', async (lang, bigger) => {
    // One line from the playhead on, which is not enough to know the language by.
    const truth = lines(60).map((l) => ({ ...l, text: `${l.text}, twenty two` }));
    const { run, log } = start({ truth, duration: 60, lang }, { quality: 'balanced' }, 55);
    const { text } = await settle(run);
    // Digits are written for English words alone.
    expect(text).toContain(lang === 'en' ? 'line at 2.5, 22' : 'line at 2.5, twenty two');
    expect(new Set(log.windows.map((w) => w.model))).toEqual(new Set(['tiny-q8_0', bigger]));
    expect(log.spawned).toBe(4);
  });

  it.each([
    // The audio, the small one, the bigger ones, and the small one again.
    [8, 6],
    [4, 4],
  ])(
    'leaves what the bigger model gets lost in to the small one, on %i cores',
    async (n, spawned) => {
      vi.stubGlobal('navigator', { hardwareConcurrency: n, deviceMemory: 8 });
      const truth = lines(200);
      const { run, log } = start(
        {
          truth,
          duration: 200,
          suffix: { parakeet: ' better' },
          bad: (model, t0, t1) => model === 'parakeet' && t0 < 125 && t1 > 95 && 'lost',
        },
        { quality: 'balanced' },
        // The small one has nothing to do there any more, but for this.
        150,
      );
      const { text } = await settle(run);
      for (const l of truth) expect(text).toContain(l.text);
      expect(text).toContain('line at 110.5\n');
      expect(text).toContain('line at 2.5 better');
      expect(log.windows.some((w) => w.model === 'base-q8_0')).toBe(false);
      expect(log.spawned).toBe(spawned);
    },
  );

  describe('on a machine with room for a pool', () => {
    const [tiny, parakeet, base] = ['tiny-q8_0', 'parakeet', 'base-q8_0'];
    const film: FakeOptions = {
      truth: lines(400),
      duration: 400,
      msPerSec: { [tiny]: 45, parakeet: 60, [base]: 90 },
      loadMs: { parakeet: 500, [base]: 500 },
    };

    it('has the bigger model in the place of the small one, also for a viewer who jumps', async () => {
      const { run, log, media } = start(film, { quality: 'balanced' });
      await until(() => log.windows.some((w) => w.model === parakeet && w.t0 > 60));
      expect(log.terminated).toBe(1);
      const before = log.windows.length;
      media.seek(300);
      await until(() => log.windows.length > before + 1);
      const [first, second] = log.windows.slice(before);
      expect(first).toMatchObject({ model: parakeet });
      expect(first?.t0).toBeGreaterThan(297);
      // One phrase for the viewer, and the next worker has the time for a whole window.
      expect((first?.t1 ?? 0) - (first?.t0 ?? 0)).toBeLessThan(6);
      expect((second?.t1 ?? 0) - (second?.t0 ?? 0)).toBeGreaterThan(8);
      const { text } = await settle(run);
      expect(text.match(/line at/g)).toHaveLength(film.truth.length);
      // Nor is it fetched again while the last of the others is still at work.
      expect(log.models).toEqual([tiny, parakeet, parakeet, parakeet]);
    });

    it.each<[string, string, Partial<FakeOptions>, string[]]>([
      [
        'the bigger one is too slow to be alone',
        'de',
        { msPerSec: { [tiny]: 160, [base]: 330 } },
        [tiny, base, base],
      ],
      ['nothing can be kept', 'en', { noStore: true }, [tiny, parakeet]],
    ])('keeps the small one at work beside it where %s', async (_why, lang, more, models) => {
      const { run, log } = start({ ...film, ...more, lang }, { quality: 'balanced' });
      const { text } = await settle(run);
      expect(text.match(/line at/g)).toHaveLength(film.truth.length);
      expect(log.models).toEqual(models);
      const small = log.windows.filter((w) => w.model === tiny);
      expect(Math.max(...small.map((w) => w.t1))).toBeGreaterThan(395);
    });

    it('leaves the small one that is back for a song when another worker comes in', async () => {
      let loads = 0;
      const loadMs = {
        get parakeet() {
          // The second one is in while the first is lost.
          return [500, 8500, 500][loads++] ?? 500;
        },
      };
      const bad = (model: string, t0: number) => model === parakeet && t0 > 60 && t0 < 95 && 'lost';
      const { run, log } = start({ ...film, loadMs, bad }, { quality: 'balanced' });
      const { text } = await settle(run);
      expect(text.match(/line at/g)).toHaveLength(film.truth.length);
      expect(log.models.filter((m) => m === tiny)).toHaveLength(2);
    });

    it('gives up English as soon where the next model needs the small one beside it', async () => {
      const lang = (t: number) => (t < 100 ? 'en' : 'es');
      const msPerSec = { [tiny]: 160, parakeet: 200, [base]: 330 };
      const { run, log } = start({ ...film, lang, msPerSec }, { quality: 'balanced' });
      await settle(run);
      expect(log.models.slice(-2)).toEqual([base, base]);
      const english = log.windows.filter((w) => w.model === parakeet);
      expect(Math.max(...english.map((w) => w.t0))).toBeLessThan(215);
    });
  });

  it.each([8, 4])(
    'leaves a film that only begins in English to the other, on %i cores',
    async (n) => {
      vi.stubGlobal('navigator', { hardwareConcurrency: n, deviceMemory: 8 });
      const { run, log } = start(
        {
          truth: lines(400),
          duration: 400,
          lang: (t0) => (t0 < 40 ? 'en' : 'es'),
          suffix: { 'base-q8_0': ' better' },
          // Of the first of it, too.
          bad: (_model, t0) => ((t0 > 38 && t0 < 50) || (t0 > 78 && t0 < 92)) && 'sure',
        },
        { quality: 'balanced' },
      );
      const { text } = await settle(run);
      // All of it by one of the two bigger ones, and what is Spanish as Spanish.
      expect(text.match(/line at/g)).toHaveLength(lines(400).length);
      expect(text.match(/ better\n/g)?.length).toBeGreaterThan(170);
      expect(text).not.toContain(' in ');
      expect(log.windows.filter((w) => w.model === 'parakeet').length).toBeLessThan(60);
      expect(log.terminated).toBe(log.spawned);
    },
  );

  it('has the other do the window before that too, whichever worker had it', async () => {
    // Three lines in Spanish that the English one is sure of, a silence, and on in Spanish.
    const { run } = start(
      {
        truth: [...lines(119), ...sparse(128, 900, 2)],
        duration: 900,
        lang: (t) => (t < 112 ? 'en' : 'es'),
        msPerSec: { 'tiny-q8_0': 43, parakeet: 57, 'base-q8_0': 90 },
        bad: (_model, t0) => t0 > 112 && t0 < 118 && 'sure',
      },
      { quality: 'balanced' },
    );
    const { text } = await settle(run);
    expect(text).not.toContain(' in en');
  });

  it.each(['written', 'lost'])(
    'has a line once that the small model began in the silence before it, %s by the bigger one',
    async (how) => {
      const truth = [...lines(15), { t0: 16, t1: 16.2, text: 'Yes.' }, ...sparse(18, 200, 2)];
      const bad = (model: string, t0: number, t1: number) =>
        how === 'lost' && model === 'parakeet' && t0 < 16 && t1 > 16.1 && how;
      const fake: FakeOptions = { truth, duration: 200, starts: { 'Yes.': 13.9 }, bad };
      const { text } = await settle(start(fake, { quality: 'balanced' }, 200).run);
      expect(text.match(/Yes/g)).toHaveLength(1);
    },
  );

  it('lets the audio worker drop what the last tier has done, and nothing sooner', async () => {
    const { run, log } = start(
      { truth: lines(90), duration: 90, msPerSec: { 'tiny-q8_0': 1, parakeet: 3 } },
      { quality: 'balanced' },
    );
    await settle(run);
    const better = log.windows.filter((w) => w.model === 'parakeet');
    expect(log.keeps.length).toBeGreaterThanOrEqual(better.length);
    // After its first window the audio past that is still there for the rest of them.
    expect(log.keeps[0]?.at(-1)?.[1]).toBeGreaterThanOrEqual(90);
    expect(log.keeps.at(-1)).toEqual([]);
  });

  describe('on a machine too small for a pool', () => {
    const [tiny, base, parakeet] = ['tiny-q8_0', 'base-q8_0', 'parakeet'];
    const film: FakeOptions = {
      truth: lines(400),
      duration: 400,
      msPerSec: { 'tiny-q8_0': 40, parakeet: 55, 'base-q8_0': 90 },
      loadMs: { parakeet: 3000 },
      suffix: { parakeet: ' better' },
    };

    it('is done by one model at a time: the bigger one takes the place of the small one', async () => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      // It gets lost in one window, and not in the halves of that.
      const bad = (model: string, t0: number, t1: number) =>
        model === parakeet && t0 > 100 && t0 < 114 && t1 - t0 > 8 && 'lost';
      const { run, log, media, states } = start({ ...film, bad }, { quality: 'balanced' });
      await until(() => log.terminated > 0);
      // From now on it does what the viewer waits for, too: a phrase first after a seek.
      const before = log.windows.length;
      media.seek(300);
      const { text } = await settle(run);
      const after = log.windows.slice(before);
      expect(new Set(after.map((w) => w.model))).toEqual(new Set(['parakeet']));
      const first = after.find((w) => w.t0 > 290);
      expect((first?.t1 ?? 0) - (first?.t0 ?? 0)).toBeLessThan(4);
      expect(text.match(/ better\n/g)).toHaveLength(film.truth.length);
      // The audio and the two models. What is told of the work only grows.
      expect([log.spawned, log.terminated]).toEqual([3, 3]);
      const done = states.flatMap((s) =>
        s.state === 'live' ? [s.heard.flat().reduce((n, [a, b]) => n + b - a, 0)] : [],
      );
      expect(done).toEqual([...done].sort((a, b) => a - b));
      expect(done.at(-1)).toBeCloseTo(800);
    });

    it('is done by the small one again when the bigger one fails after all', async () => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const told = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const from = performance.now();
      const { run, log } = start(
        { ...film, bad: (model, t0) => model !== 'tiny-q8_0' && t0 > 150 && 'fails' },
        { quality: 'balanced' },
      );
      const { text } = await settle(run);
      for (const l of film.truth) expect(text).toContain(l.text);
      // It is given up in seconds, for there are no lines meanwhile.
      expect(performance.now() - from).toBeLessThan(90_000);
      expect(told).toHaveBeenCalledTimes(2);
      expect(log.terminated).toBe(log.spawned);
      told.mockRestore();
    });

    const lost = (model: string, t0: number, t1: number) => t0 < 205 && t1 > 200 && model;
    it.each<[string, Partial<FakeOptions>, number]>([
      [
        'cannot be had for the rest',
        { noMore: tiny, bad: (...w) => lost(...w) === parakeet && 'lost' },
        190,
      ],
      [
        'fails on the rest',
        { bad: (...w) => lost(...w) && (w[0] === tiny ? 'fails' : 'lost') },
        190,
      ],
      [
        // The other bigger one would be too slow for this device, were there a choice.
        'cannot be had when the language changes',
        {
          noMore: tiny,
          lang: (t) => (t < 100 ? 'en' : 'es'),
          msPerSec: { [tiny]: 150, parakeet: 200, [base]: 320 },
        },
        film.truth.length,
      ],
    ])('goes on without the small one when that %s', async (_why, trouble, least) => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const told = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { run, log, states } = start({ ...film, ...trouble }, { quality: 'balanced' });
      const { text } = await settle(run);
      expect(text.match(/line at/g)?.length).toBeGreaterThanOrEqual(least);
      expect(text).not.toContain(' in ');
      expect(states.at(-1)?.state).toBe('complete');
      // Nothing is said to be done before it is: that grows by a window at a time.
      const done = states.flatMap((s) => (s.state === 'live' ? [s.covered] : []));
      expect(Math.max(...done.map((s, i) => s - (done[i - 1] ?? 0)))).toBeLessThan(20);
      expect(told).toHaveBeenCalledOnce();
      expect(log.terminated).toBe(log.spawned);
      told.mockRestore();
    });

    it.each([40, 170])(
      'has the small one beside the English one for a song, at %i ms for a second',
      async (ms) => {
        vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
        const song = (t0: number) => t0 > 100 && t0 < 150;
        // A single window later on is left to it in the end.
        const bad = (model: string, t0: number) =>
          model === parakeet && (song(t0) || (t0 > 300 && t0 < 311)) && 'lost';
        // It is not in before the song is over.
        const loadMs = { parakeet: 3000, [tiny]: 120 * ms };
        const msPerSec = { [tiny]: ms, parakeet: 1.3 * ms };
        const fake = { ...film, bad, loadMs, msPerSec };
        const { run, log, states } = start(fake, { quality: 'balanced' });
        const { text } = await settle(run);
        expect(text.match(/line at/g)).toHaveLength(film.truth.length);
        expect(text.match(/ better/g)?.length).toBeGreaterThan(165);
        // What is told of the work goes on while it comes in.
        const done = states.flatMap((s) => (s.state === 'live' ? [s.covered] : []));
        expect(Math.max(...done.map((s, i) => s - (done[i - 1] ?? 0)))).toBeLessThan(31);
        expect(log.models).toEqual([tiny, parakeet, tiny, tiny]);
        // The lines of the song are there before the rest of the film is done.
        const last = log.windows.findLastIndex((w) => song(w.t0));
        expect(log.windows[last]?.model).toBe(tiny);
        expect(last).toBeLessThan(log.windows.findIndex((w) => w.t0 > 290));
        expect(log.windows.at(-1)?.t0).toBeGreaterThan(299);
        // The English one hears only the beginning of it in halves.
        const tries = log.windows.filter((w) => w.model === parakeet && song(w.t0));
        expect(tries.length).toBeLessThan(20);
      },
    );

    it('has the small one finish a song that it has written half of', async () => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      let half = 0;
      const bad = (model: string, t0: number, t1: number) => {
        if (model === tiny) return false;
        half ||= Math.max(...log.windows.filter((w) => w.done).map((w) => w.t1));
        return t1 > half - 10 && t0 < half + 10 && 'lost';
      };
      const { run, log } = start({ ...film, bad }, { quality: 'balanced' });
      const { text } = await settle(run);
      expect(text.match(/line at/g)).toHaveLength(film.truth.length);
      expect(log.windows.at(-1)?.model).toBe(parakeet);
    });

    it('has the small one back for a viewer who jumps, and not for a scene it has written', async () => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const fake: FakeOptions = {
        truth: lines(900),
        duration: 900,
        loadMs: { parakeet: 30_000 },
        msPerSec: { [tiny]: 60, parakeet: 80 },
        lang: (t) => (t > 100 && t < 140 ? 'es' : 'en'),
      };
      const { run, log, media } = start(fake, { quality: 'balanced' });
      await until(() => log.windows.some((w) => w.model === parakeet && w.t0 > 126));
      expect(log.models).toEqual([tiny, parakeet]);
      media.seek(700);
      await settle(run);
      expect(log.models).toEqual([tiny, parakeet, tiny]);
    });

    it('leaves a song behind the viewer until the rest is done', async () => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const bad = (model: string, t0: number) =>
        model === parakeet && t0 > 100 && t0 < 140 && 'lost';
      const { run, log } = start({ ...film, bad }, { quality: 'balanced' }, 300);
      await until(() => log.windows.some((w) => w.t0 > 200 && w.t0 < 290));
      expect(log.models).toEqual([tiny, parakeet]);
      const { text } = await settle(run);
      expect(text.match(/line at/g)).toHaveLength(film.truth.length);
    });

    it('goes by how quick the small one is with no other beside it', async () => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const lang = (t: number) => (t < 100 ? 'en' : 'es');
      const msPerSec = {
        get [tiny]() {
          // Two are at work until the English one is stopped.
          return log.models.length === 3 && log.terminated === 1 ? 250 : 125;
        },
        parakeet: 160,
        [base]: 250,
      };
      const { run, log } = start({ ...film, lang, msPerSec }, { quality: 'balanced' });
      await settle(run);
      expect(log.models).toEqual([tiny, parakeet, tiny, base]);
      // After 45 seconds, and not the two minutes of a slow one.
      expect(log.windows.filter((w) => w.model === parakeet).at(-1)?.t0).toBeLessThan(170);
    });

    it('does not think again whether this device is quick enough once it has changed models', async () => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      // By the English one's time the next one takes 270, and by the small one's 330. That is in
      // late, and does what was given up after the change.
      const msPerSec = {
        [tiny]: 160,
        get parakeet() {
          // Slower once it is back, when that takes 310.
          return log.models.includes(base) ? 198 : 172;
        },
        [base]: 330,
      };
      const fake: FakeOptions = {
        truth: lines(1200),
        duration: 1200,
        lang: (t) => ((t > 200 && t < 290) || (t > 700 && t < 900) ? 'es' : 'en'),
        msPerSec,
        loadMs: { ...film.loadMs, [tiny]: 6000 },
        suffix: { parakeet: ' better', [base]: ' better' },
      };
      const { run, log } = start(fake, { quality: 'balanced' });
      const { text } = await settle(run);
      expect(text.match(/ better/g)?.length).toBeGreaterThan(590);
    });

    it('has the small one leave again after a look further on', async () => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const fake: FakeOptions = {
        truth: lines(3600),
        duration: 3600,
        msPerSec: { [tiny]: 60, parakeet: 80 },
        bad: (model, t0) =>
          model === parakeet && ((t0 > 100 && t0 < 140) || (t0 > 3025 && t0 < 3040)) && 'lost',
      };
      const { run, log, media } = start(fake, { quality: 'balanced' });
      await until(() => log.windows.some((w) => w.model === parakeet));
      media.seek(3000);
      await until(() => log.windows.some((w) => w.model === parakeet && w.t0 > 3050));
      media.seek(0);
      await settle(run);
      // Not all that lies between, only what the English one got lost in.
      const small = log.windows.filter((w) => w.model === tiny && w.t0 > 200 && w.t0 < 2990);
      expect(small.length).toBeLessThan(20);
    });

    it('has the small one do a scene to the end that the viewer went back from', async () => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const lang = (t: number) => (t > 330 && t < 370 ? 'es' : 'en');
      const fake = { ...film, lang, loadMs: {} };
      const { run, log, media } = start(fake, { quality: 'balanced' }, 300);
      await until(() => log.models.length > 2);
      const before = log.windows.length;
      media.seek(100);
      await settle(run);
      const after = log.windows.slice(before);
      const last = after.findLastIndex((w) => w.model === tiny && lang(w.t0) === 'es');
      expect(last).toBeGreaterThan(0);
      expect(last).toBeLessThan(after.findIndex((w) => w.t0 < 10));
    });

    describe('where the one for all languages is too slow', () => {
      const slow = { ...film, msPerSec: { [tiny]: 170, parakeet: 226 } };
      beforeEach(() => vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 }));

      it('stays with the English one after a song when the small one cannot be had', async () => {
        const told = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const bad = (model: string, t0: number) =>
          model === parakeet && t0 > 100 && t0 < 170 && 'lost';
        const { run, log } = start({ ...slow, bad, noMore: tiny }, { quality: 'balanced' });
        const { text } = await settle(run);
        told.mockRestore();
        expect(text.match(/ better/g)?.length).toBeGreaterThan(155);
        expect(log.models).not.toContain(base);
      });

      it('leaves a film to the small one that goes on in another language', async () => {
        const lang = (t: number) => (t < 100 ? 'en' : 'es');
        const bad = (model: string, t0: number) =>
          model === parakeet && t0 > 170 && t0 < 186 && 'sure';
        const { run, log } = start({ ...slow, lang, bad }, { quality: 'balanced' });
        const { text } = await settle(run);
        expect(text.match(/line at/g)).toHaveLength(film.truth.length);
        expect(text).not.toContain(' in ');
        expect(log.models).toEqual([tiny, parakeet, tiny]);
      });
    });

    it.each<[string, (log: FakeLog) => boolean]>([
      ['', (log) => log.windows.some((w) => w.model === parakeet && w.t0 > 100)],
      [' when the small one is back for the rest', (log) => log.models.length > 2],
    ])('gives up in three minutes on sound that cannot be read any more%s', async (_when, now) => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const bad = (...w: [string, number, number]) => lost(...w) === parakeet && 'lost';
      const fake: FakeOptions = { ...film, bad };
      const { run, log } = start(fake, { quality: 'balanced' });
      await until(() => now(log));
      fake.badReads = 1e9;
      const from = performance.now();
      await expect(settle(run)).rejects.toThrow('Failed to fetch');
      expect(performance.now() - from).toBeLessThan(200_000);
    });

    it('ends with the reason when none can be had any more', async () => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const told = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const lang = (t: number) => (t < 100 ? 'en' : 'es');
      const { run, log } = start(
        { ...film, lang, noMore: tiny, noModel: base },
        { quality: 'balanced' },
      );
      await expect(settle(run)).rejects.toThrow('answered 503');
      expect(log.terminated).toBe(log.spawned);
      told.mockRestore();
    });

    it.each<[string, Partial<FakeOptions>, string[], number?]>([
      [
        'the English one gets lost again when it has come back',
        { bad: (model, t0) => model === 'parakeet' && t0 > 200 && 'lost' },
        [tiny, parakeet, tiny, base, tiny, parakeet, tiny, base],
      ],
      [
        'there are two scenes in Spanish',
        {
          lang: (t) => ((t > 130 && t < 230) || (t > 500 && t < 600) ? 'es' : 'en'),
          msPerSec: { 'tiny-q8_0': 120, parakeet: 160, 'base-q8_0': 250 },
        },
        [tiny, parakeet, tiny, base, tiny, parakeet, tiny, base, tiny, parakeet],
      ],
      [
        'none is kept and there is a scene in Spanish',
        { noStore: true, lang: (t) => (t > 100 && t < 300 ? 'es' : 'en') },
        [tiny, parakeet, tiny, base],
      ],
      [
        'none is kept and there is a scene in English',
        { noStore: true, lang: (t) => (t > 100 && t < 300 ? 'en' : 'es') },
        [tiny, base],
      ],
      [
        'none is kept and there are songs',
        { noStore: true, bad: (model, t0) => model === parakeet && t0 % 200 > 160 && 'lost' },
        [tiny, parakeet, tiny],
      ],
      [
        'somebody talks between the songs',
        {
          msPerSec: { 'tiny-q8_0': 8, parakeet: 20 },
          bad: (model, t0) =>
            model === parakeet && [8, 9, 11, 13].includes(Math.round(t0 / 14)) && 'lost',
        },
        [tiny, parakeet, tiny],
      ],
      ['only the end is in English', { lang: (t) => (t > 730 ? 'en' : 'es') }, [tiny, base]],
      [
        'the English one cannot be had again near the end',
        { noMore: parakeet, lang: (t) => (t > 300 && t < 500 ? 'es' : 'en') },
        [tiny, parakeet, tiny, base, tiny, parakeet, base],
      ],
      [
        'there is a song under the credits',
        { bad: (model, t0) => model === 'parakeet' && t0 > 780 && 'lost' },
        [tiny, parakeet, tiny],
      ],
      [
        'the English one fails near the end',
        { bad: (model, t0) => model === 'parakeet' && t0 > 780 && 'fails' },
        [tiny, parakeet, tiny],
      ],
      ['nobody says how long it is', { untold: true }, [tiny, parakeet]],
      ['nobody does and it starts in the middle', { untold: true }, [tiny, parakeet], 450],
    ])('loads no model in vain where %s', async (_where, fake, models, at) => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const told = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const truth = lines(900);
      const { run, log } = start({ truth, duration: 900, ...fake }, { quality: 'balanced' }, at);
      const { text } = await settle(run);
      told.mockRestore();
      expect(log.models).toEqual(models);
      expect(text.match(/line at/g)).toHaveLength(truth.length);
    });

    it.each<[string, object, Partial<FakeOptions>?, Partial<ResolvedTranscribe>?]>([
      ['with little memory', { deviceMemory: 2 }],
      ['with a touch screen that says nothing of its memory', { maxTouchPoints: 5 }],
      ['that is slow', { deviceMemory: 8 }, { msPerSec: { 'tiny-q8_0': 250 } }],
      ['too slow for the largest', { deviceMemory: 8 }, { lang: 'de' }, { quality: 'best' }],
      ['with nothing to hear', { deviceMemory: 8 }, { truth: [] }],
    ])('is left to the small model %s', async (_what, machine, fake = {}, over = {}) => {
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, ...machine });
      const { run, log } = start({ ...film, ...fake }, { quality: 'balanced', ...over });
      const { text } = await settle(run);
      for (const l of fake.truth ?? film.truth) expect(text).toContain(l.text);
      // The audio and one model.
      expect(log.spawned).toBe(2);
    });
  });

  it('takes no language for the film that it is hardly sure of', async () => {
    const { log, run, states } = start({
      truth: lines(90),
      duration: 90,
      lang: (t: number) => (t < 30 ? 'cy' : 'en'),
      odds: () => 1.5,
    });
    await settle(run);
    expect(log.windows.map((w) => w.opts.language)).not.toContain('cy');
    const live = states.filter((s) => s.state === 'live');
    expect(live.map((s) => s.language)).not.toContain('cy');
    expect(live.at(-1)).toMatchObject({ language: 'en' });
  });

  it('takes a language only once two windows with speech agree on it', async () => {
    const { run, states } = start({ truth: lines(30), duration: 30, langs: ['ja', 'en', 'en'] });
    await settle(run);
    const live = states.filter((s) => s.state === 'live');
    expect(live[0]).toMatchObject({ language: null });
    expect(live.at(-1)).toMatchObject({ language: 'en' });
    expect(live.some((s) => s.language === 'ja')).toBe(false);
  });

  it.each<[string, number, (t: number) => string, string, string]>([
    ['goes on in English', 8, (t) => (t < 60 ? 'es' : 'en'), 'en', 'parakeet'],
    ['goes on in English', 4, (t) => (t < 60 ? 'es' : 'en'), 'en', 'parakeet'],
    ['goes on in German', 8, (t) => (t < 60 ? 'es' : 'de'), 'de', 'base-q8_0'],
    // Half and half: the one it is said to be in may be either.
    ['goes back and forth', 8, (t) => (Math.floor(t / 50) % 2 ? 'en' : 'es'), '', 'base-q8_0'],
    ['has a scene in Spanish', 8, (t) => (t > 95 && t < 195 ? 'es' : 'en'), 'en', 'parakeet'],
    ['has a scene in Spanish', 4, (t) => (t > 95 && t < 195 ? 'es' : 'en'), 'en', 'parakeet'],
  ])('writes what is said in its own language where a film %s, on %i cores', async (...args) => {
    const [, hardwareConcurrency, lang, most, last] = args;
    vi.stubGlobal('navigator', { hardwareConcurrency, deviceMemory: 8 });
    const truth = lines(450);
    const { run, log, states } = start({ truth, duration: 450, lang }, { quality: 'balanced' });
    const { text } = await settle(run);
    expect(text.match(/line at/g)).toHaveLength(truth.length);
    expect(text).not.toContain(' in ');
    // Found out twice for each change, once for each model. Not for every window.
    expect(log.windows.filter((w) => w.opts.language !== lang(w.t0)).length).toBeLessThan(38);
    expect(states.filter((s) => s.state === 'live').at(-1)).toMatchObject({
      language: most || expect.any(String),
    });
    // English has a bigger model of its own.
    expect(log.windows.findLast((w) => w.model !== 'tiny-q8_0')?.model).toBe(last);
  });

  const answers = ({ t0 }: Truth) => (Math.floor(t0 / 16) % 2 ? t0 % 16 === 0.5 : t0 % 16 < 8);
  it.each<[string, Truth[], number, string]>([
    ['little is said after it', [...lines(100), ...sparse(100, 400, 8)], 0, 'en'],
    ['some of that is like a third', [...lines(100), ...sparse(100, 400, 8)], 0, 'ja'],
    ['the viewer is at the very end', lines(400), 400, 'en'],
    [
      'some still say a word in the old one',
      [...lines(100), ...sparse(130, 400, 2).filter(answers)],
      0,
      'es',
    ],
  ])('hears that a film has changed its language where %s', async (...args) => {
    const [, truth, at, every2nd] = args;
    const later = (t: number) => (Math.floor(t / 16) % 2 ? every2nd : 'en');
    const lang = (t: number) => (t < 100 ? 'es' : later(t));
    // Not so sure that a few windows here and there would be enough.
    const odds = () => 15;
    const { run, log } = start({ truth, duration: 400, lang, odds }, {}, at);
    const { text } = await settle(run);
    expect((text.match(/ in es/g) ?? []).length).toBeLessThan(5);
    // Whole windows, though the viewer has nothing ahead.
    expect(log.windows.length).toBeLessThan(70);
  });

  it.each<[string, number, (t: number) => boolean]>([
    ['one window of talk, and later on three with a short line in each', 370, () => true],
    ['one of two short lines', 700, (t) => t % 48 > 24],
  ])('goes on in the language of a film that has %s in another one', async (...args) => {
    const [, duration, other] = args;
    const lang = (t: number) => ((t > 200 && t < 214) || (t > 300 && other(t)) ? 'ja' : 'de');
    const truth = [...lines(300), ...sparse(300, duration, 24)];
    const { run, log } = start({ truth, duration, lang });
    await settle(run);
    expect(log.windows.filter((w) => lang(w.t0) === 'ja').length).toBeGreaterThan(3);
    expect(log.windows.some((w) => w.opts.language === 'ja')).toBe(false);
  });

  it('writes a word in the old language in a scene in the new one as what it is', async () => {
    const lang = (t: number) => (t < 100 || Math.floor(t / 16) % 2 ? 'en' : 'es');
    const truth = [...lines(100), ...sparse(130, 400, 2).filter(answers)];
    const odds = (t: number) => (lang(t) === 'en' ? 1000 : 30);
    const { text } = await settle(start({ truth, duration: 400, lang, odds }).run);
    expect(text).not.toContain(' in ');
  });

  it.each([
    [0, 4],
    [600, 4],
    [600, 8],
  ])(
    'has the small model go over what the English one gave up, from %i on %i cores',
    async (...args) => {
      const [at, hardwareConcurrency] = args;
      vi.stubGlobal('navigator', { hardwareConcurrency, deviceMemory: 8 });
      const lang = (t: number) => (t > 150 && t < 250 ? 'es' : 'en');
      const odds = (t: number, model: string) =>
        model !== 'tiny-q8_0' && lang(t) === 'es' ? 1 : 30;
      // The small one has more to do than that.
      const bad = (model: string, t0: number) =>
        model === 'parakeet' && ((t0 > 50 && t0 < 65) || (t0 > 700 && t0 < 715)) && 'lost';
      const fake = { truth: lines(900), duration: 900, lang, odds, bad };
      const { run, log } = start(fake, { quality: 'balanced' }, at);
      const { text } = await settle(run);
      expect(text).not.toContain(' in ');
      // That and no more.
      const small = log.windows.filter((w) => w.model === 'tiny-q8_0');
      expect(small.filter((w) => w.t0 > 230 && w.t0 < 580).length).toBeLessThan(3);
    },
  );

  it('has it finish that where the next model is on this device, and in at once', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
    const lang = (t: number) => (t > 154 && t < 254 ? 'es' : 'en');
    const odds = (t: number, model: string) =>
      model !== 'tiny-q8_0' && t > 149 && t < 254 ? 1 : 30;
    const bad = (model: string, t0: number) =>
      model === 'parakeet' && t0 > 125 && t0 < 154 && 'lost';
    const msPerSec = { 'tiny-q8_0': 120, parakeet: 160, 'base-q8_0': 250 };
    const loadMs = { 'tiny-q8_0': 500, parakeet: 1000, 'base-q8_0': 700 };
    const fake = { truth: lines(900), duration: 900, lang, odds, bad, msPerSec, loadMs };
    const { run } = start(fake, { quality: 'balanced' }, 600);
    expect((await settle(run)).text).not.toContain(' in ');
  });

  it('does not wait for the small model where that fails', async () => {
    vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
    const lang = (t: number) => (t > 150 && t < 250 ? 'es' : 'en');
    const bad = (model: string, t0: number, t1: number) =>
      model === 'tiny-q8_0' && t0 < 175 && t1 > 165 && 'fails';
    const { run } = start({ truth: lines(400), duration: 400, lang, bad }, { quality: 'balanced' });
    const from = performance.now();
    await settle(run);
    expect(performance.now() - from).toBeLessThan(60_000);
  });

  it('hears a language that comes back again and again for one window', async () => {
    const lang = (t: number) => (t % 100 > 60 && t % 100 < 74 ? 'es' : 'en');
    const { run, log } = start({ truth: lines(700), duration: 700, lang });
    const { text } = await settle(run);
    expect(log.windows.filter((w) => lang(w.t0) === 'es').length).toBeGreaterThan(6);
    // The first ones too, which were written as English.
    expect(text).not.toContain(' in ');
  });

  it.each<[string, (t: number) => boolean, (t: number) => number, number]>([
    ['one window is in', (t) => t % 100 < 14 && t > 90 && t < 214, (t) => (t < 150 ? 1000 : 30), 1],
    ['others sound a little like', (t) => t % 100 > 60 && t % 100 < 88, () => 10, 0],
  ])('is sure before it takes a language that only %s', async (_what, there, odds, count) => {
    const lang = (t: number) => (there(t) ? 'ja' : 'de');
    const { run, log } = start({ truth: lines(900), duration: 900, lang, odds });
    await settle(run);
    expect(log.windows.filter((w) => w.opts.language === 'ja')).toHaveLength(count);
  });

  it('keeps what the small model heard in another language, however sure the English one is', async () => {
    const lang = (t: number) => (t > 95 && t < 125 ? 'es' : 'en');
    const msPerSec = { 'tiny-q8_0': 1, parakeet: 3 };
    const { run, log } = start(
      { truth: lines(300), duration: 300, lang, msPerSec, bad: () => 'sure' },
      { quality: 'balanced' },
    );
    const { text } = await settle(run);
    expect(text).not.toContain(' in ');
    expect(log.windows.some((w) => w.model === 'base-q8_0')).toBe(false);
  });

  it('does not take a language from windows that gave no lines', async () => {
    // Music for the first 24 s: whisper hears "Japanese" in it and writes only notes.
    const truth = lines(80).map((l) => (l.t0 < 24 ? { ...l, text: '♪' } : l));
    const { run, states } = start({
      truth,
      duration: 80,
      langs: ['ja', 'ja'],
    });
    await settle(run);
    expect(states.some((s) => s.language === 'ja')).toBe(false);
    expect(states.filter((s) => s.state === 'live').at(-1)).toMatchObject({ language: 'en' });
  });
});

describe('trouble on the way', () => {
  it.each<[string, Partial<FakeOptions>]>([
    ['cannot be had', { noModel: 'base-q8_0' }],
    ['takes its worker down', { killed: 'base-q8_0' }],
  ])('does the whole file with the small model when the bigger one %s', async (_why, trouble) => {
    const told = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const truth = lines(80);
    const { run, states, log } = start(
      { truth, duration: 80, lang: 'de', ...trouble },
      { quality: 'balanced' },
      30,
    );
    const { text } = await settle(run);
    for (const l of truth) expect(text).toContain(l.text);
    expect(states.at(-1)?.state).toBe('complete');
    expect(told).toHaveBeenCalledOnce();
    // A worker that failed still holds its memory until it is stopped.
    expect(log.terminated).toBe(log.spawned);
    told.mockRestore();
  });

  it.each<[string, Partial<FakeOptions>]>([
    ['cannot be had', { noModel: 'parakeet' }],
    ['fails on every window', { bad: (model) => model === 'parakeet' && 'fails' }],
  ])('does English with the model for all languages when its own %s', async (_why, trouble) => {
    const told = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { run, log } = start(
      { truth: lines(80), duration: 80, suffix: { 'base-q8_0': ' better' }, ...trouble },
      { quality: 'balanced' },
    );
    const { text } = await settle(run);
    expect(text.match(/line at .* better\n/g)).toHaveLength(lines(80).length);
    expect(told).toHaveBeenCalledOnce();
    expect(log.terminated).toBe(log.spawned);
    told.mockRestore();
  });

  it('goes on without a bigger model that fails on every window', async () => {
    const told = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const truth = lines(80);
    const { run, states } = start(
      { truth, duration: 80, bad: (model) => model !== 'tiny-q8_0' && 'fails' },
      { quality: 'balanced' },
    );
    const { text } = await settle(run);
    for (const l of truth) expect(text).toContain(l.text);
    expect(states.at(-1)?.state).toBe('complete');
    // Of each of the two.
    expect(told).toHaveBeenCalledTimes(2);
    told.mockRestore();
  });

  it('downloads the bigger model once, for as many workers as there are', async () => {
    const fake = { truth: lines(60), duration: 60, msPerSec: { parakeet: 12 } };
    const kept = start(fake, { quality: 'balanced' });
    const lost = start({ ...fake, noStore: true }, { quality: 'balanced' });
    await settle(Promise.all([kept.run, lost.run]));
    // The audio, the live tier and two with the bigger model; one where nothing can be kept.
    expect(kept.log.spawned).toBe(4);
    expect(lost.log.spawned).toBe(3);
  });

  it('asks again for audio that did not come, at once after a seek', async () => {
    const truth = lines(20);
    const { run, log, media, states } = start({ truth, duration: 20, badReads: 6 });
    // More seeks than there are tries: a viewer who looks around does not use them up.
    const at = setInterval(() => media.seek(0), 250);
    const { text } = await settle(run);
    clearInterval(at);
    expect(log.reads.length).toBeGreaterThan(6);
    for (const l of truth) expect(text).toContain(l.text);
    expect(states.some((s) => s.state === 'error')).toBe(false);
  });

  it('waits for audio that stays away after a silent opening', async () => {
    const fake = { truth: sparse(30, 60, 2), duration: 60, badReads: 0 };
    const { run, log } = start(fake);
    await until(() => log.reads.length > 0);
    await until(() => log.listens.length > 0);
    fake.badReads = log.reads.length + 6;
    const { text } = await settle(run);
    expect(text.match(/line at/g)).toHaveLength(fake.truth.length);
  });

  it('gives up on audio that never comes', async () => {
    const { run, log, states } = start({ truth: lines(20), duration: 20, badReads: 1e9 });
    const from = performance.now();
    await expect(settle(run)).rejects.toThrow('Failed to fetch');
    expect(performance.now() - from).toBeGreaterThan(7000);
    // One by the worker itself, and four by the page.
    expect(log.reads.length).toBe(5);
    expect(states.at(-1)?.state).toBe('error');
  });

  it('finds the end of a file that does not say where it is', async () => {
    const truth = lines(50);
    const { run, states } = start({ truth, duration: 50, untold: true }, {}, 20);
    const { text } = await settle(run);
    for (const l of truth) expect(text).toContain(l.text);
    expect(states.at(-1)?.state).toBe('complete');
  });

  it('gives the model a language it knows', async () => {
    const { run, log } = start({ truth: lines(20), duration: 20 }, { language: 'pt-BR' });
    await settle(run);
    expect(new Set(log.windows.map((w) => w.opts.language))).toEqual(new Set(['pt']));
  });

  it.each([
    ['de', 'en'],
    ['en', 'es'],
  ])(
    'writes a film in the language the page says it is in, %s, though it sounds like %s',
    async (language, lang) => {
      const film = { truth: lines(300), duration: 300, lang };
      const { run, log } = start(film, { language, quality: 'balanced' });
      await settle(run);
      expect(new Set(log.windows.map((w) => w.opts.language))).toEqual(new Set([language]));
      // The English model has no part in the one, and is given up for good in the other.
      const models = log.windows.map((w) => w.model);
      expect(models.lastIndexOf('parakeet')).toBeLessThan(models.indexOf('base-q8_0'));
    },
  );
});

describe('any film', () => {
  it('is finished whatever its pauses, while the viewer plays on and seeks', async () => {
    let seed = 11;
    const rnd = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const runs = Array.from({ length: 60 }, async (_, i) => {
      const duration = 20 + 60 * rnd();
      const truth: Truth[] = [];
      for (let t = 6 * rnd(); t < duration - 1; ) {
        const t1 = Math.min(duration, t + 0.4 + 5 * rnd());
        truth.push({ t0: t, t1, text: `line ${truth.length} said` });
        t = t1 + (rnd() < 0.3 ? 2 + 12 * rnd() : 0.1 + rnd());
      }
      const at = duration * rnd();
      const msPerSec = { 'tiny-q8_0': 1 + 12 * rnd(), parakeet: 1 + 12 * rnd() };
      const quality = i % 3 ? 'balanced' : 'fast';
      const { log, media, run } = start({ truth, duration, msPerSec }, { quality }, at);
      const moving =
        i % 2 &&
        setInterval(() => {
          if (rnd() < 0.1) media.seek(duration * rnd());
          else media.currentTime = Math.min(duration, media.currentTime + rnd());
        }, 40);
      const { text } = await settle(run);
      if (moving) clearInterval(moving);
      const heard = new Intervals(SEAM);
      for (const w of log.windows)
        if (w.done && (i % 3 === 0 || w.model !== 'tiny-q8_0')) heard.add(w.t0, w.t1);
      for (const l of truth) {
        if (l.t1 - l.t0 > 2 * SEAM) expect(heard.has(l.t0 + SEAM, l.t1 - SEAM)).toBe(true);
        // The stand-in says a line only to who hears its start.
        if (!moving && (at < l.t0 || at > l.t1)) expect(text).toContain(l.text);
      }
    });
    await settle(Promise.all(runs));
  }, 20_000);
});

describe('captions off in the browser menu', () => {
  it('pauses the transcription, and resumes at the playhead when AI subtitles is picked', async () => {
    stubCue();
    const { log, media, states, run } = start(
      { truth: lines(60), duration: 60, msPerSec: { 'tiny-q8_0': 20 } },
      {},
      0,
      true,
    );
    await until(() => log.windows.length >= 2);

    media.pick(null);
    await until(() => states.some((s) => s.state === 'paused'));
    // The window in flight finishes; nothing new is asked for.
    await pass(200);
    const asked = log.windows.length;
    await pass(600);
    expect(log.windows.length).toBe(asked);
    expect(states.at(-1)?.state).toBe('paused');

    (media as { currentTime: number }).currentTime = 40;
    media.pick('AI subtitles');
    await until(() => log.windows.length > asked);
    const next = log.windows[asked];
    expect(next?.t0).toBeGreaterThanOrEqual(40);
    expect(next?.t1).toBeLessThanOrEqual(42.5);
    await settle(run);
  });
});

describe('a seek', () => {
  it.each([true, false])('drops a window far from it (one that can be: %s)', async (can) => {
    interrupts(can);
    const ac = new AbortController();
    const { spawn, log } = fakeSpawn({
      truth: lines(120),
      duration: 120,
      msPerSec: { 'tiny-q8_0': 1000 },
    });
    const media = fakeMedia(0, 120);
    const run = new Subbot(
      { media, config: config(), signal: ac.signal },
      { ...DEPS, spawn },
    ).run();
    // The second window, about two seconds of work, has just begun.
    await until(() => log.windows.length === 2);
    media.seek(90);
    await until(() => log.windows.length === 3);
    expect(log.windows[1]?.done).toBe(false);
    expect(log.terminated).toBe(can ? 0 : 1);
    expect(log.windows[2]?.t0).toBeGreaterThanOrEqual(90);
    expect(log.windows[2]?.t1).toBeLessThanOrEqual(92.5);
    ac.abort();
    await expect(settle(run)).rejects.toMatchObject({ code: 'aborted' });
  });

  it('while a window is listened to is not answered with that window', async () => {
    const { log, media, run } = start({ truth: lines(200), duration: 200, listenMs: 40 });
    await until(() => log.listens.length === 1);
    media.seek(120);
    await until(() => log.windows.length > 0);
    expect(log.windows[0]?.t0).toBeGreaterThanOrEqual(120);
    await settle(run);
  });

  it('reads once for a bar that is dragged, where it comes to rest', async () => {
    const { log, media, run } = start({ truth: lines(300), duration: 300, readMs: () => 30 });
    await until(() => log.reads.length === 1);
    for (let t = 100; t <= 200; t += 5) {
      media.seek(t);
      await pass(10);
    }
    // The first place it went to, and no other on the way.
    expect(log.reads.length).toBeLessThanOrEqual(2);
    await until(() => log.windows.length > 0);
    expect(log.windows[0]?.t0).toBeGreaterThanOrEqual(200);
    expect(log.windows[0]?.t0).toBeLessThanOrEqual(200.5);
    expect(log.cancelled).toBeGreaterThan(0);
    media.play('https://x.test/b.mp4');
    await expect(settle(run)).rejects.toMatchObject({ code: 'aborted' });
  });

  it('that leaves the next window as it is does not read it again', async () => {
    const { log, media, run } = start({
      truth: lines(100),
      duration: 100,
      readMs: (t0) => (t0 > 20 ? 60 : 1),
    });
    await until(() => log.reads.length === 4);
    // Back into what is done already.
    media.seek(3);
    await pass(30);
    expect(log.reads).toHaveLength(4);
    await settle(run);
    expect(log.cancelled).toBe(0);
  });

  it('stops the read of what would have come next', async () => {
    const { log, media, run } = start({
      truth: lines(200),
      duration: 200,
      readMs: (t0) => (t0 > 0 && t0 < 60 ? 5000 : 1),
    });
    // The first window is done, and the sound of the second still on its way.
    await until(() => log.windows[0]?.done === true);
    await pass(100);
    expect(log.reads).toHaveLength(2);
    media.seek(120);
    await until(() => log.windows.length > 1);
    expect(log.windows[1]?.t0).toBeGreaterThanOrEqual(120);
    expect(log.cancelled).toBe(1);
    media.play('https://x.test/b.mp4');
    await expect(settle(run)).rejects.toMatchObject({ code: 'aborted' });
  });

  it('does not wait for audio of the place the viewer has left', async () => {
    const ac = new AbortController();
    const { spawn, log } = fakeSpawn({
      truth: lines(120),
      duration: 120,
      // The far end of a file that is still coming in.
      readMs: (t0) => (t0 > 60 ? 60_000 : 1),
    });
    const media = fakeMedia(90, 120);
    const run = new Subbot(
      { media, config: config(), signal: ac.signal },
      { ...DEPS, spawn },
    ).run();
    await until(() => log.reads.length === 1);
    media.seek(30);
    await until(() => log.windows.length > 0);
    expect(log.windows[0]?.t0).toBeGreaterThanOrEqual(30);
    expect(log.windows[0]?.t0).toBeLessThanOrEqual(30.5);
    ac.abort();
    await expect(settle(run)).rejects.toMatchObject({ code: 'aborted' });
  });
});

describe('a host that answers the player and not a worker', () => {
  const url = 'https://x.test/film.m3u8';
  const film = { truth: lines(20), duration: 20, guarded: url };
  /** hls.js, with a loader that does `load` with what is asked of it. */
  const hls = (
    load: (to: { onSuccess: (r: object) => void; onError: (e: object) => void }) => void,
  ) => ({
    url,
    levels: [],
    on: () => {},
    config: {
      loader: class {
        load(_what: object, _how: object, to: never) {
          load(to);
        }
      },
    },
  });

  it('is asked through the player, and the film is done like any other', async () => {
    const player = hls((to) => to.onSuccess({ data: '#EXTM3U', code: 200 }));
    const { run, states } = start(film, {}, 0, false, player);
    const { text } = await settle(run);
    expect(text.match(/-->/g)).toHaveLength(film.truth.length);
    expect(states.at(-1)).toMatchObject({ state: 'complete' });
  });

  it('is given up when it does not answer the player either, with both answers', async () => {
    const player = hls((to) => to.onError({ code: 404 }));
    const { run, log } = start(film, {}, 0, false, player);
    await expect(settle(run)).rejects.toThrow(
      `${url} answered 403; through the player: ${url} answered 404`,
    );
    expect(log.terminated).toBe(log.spawned);
  });

  it('is not waited for for ever', async () => {
    const from = performance.now();
    const { run } = start(
      film,
      {},
      0,
      false,
      hls(() => {}),
    );
    await expect(settle(run)).rejects.toThrow(
      `${url} answered 403; through the player: ${url} did not answer`,
    );
    expect(performance.now() - from).toBeLessThan(LOAD_MS + 1000);
  });

  it('is asked through the player too when it refuses the worker only what the playlist names', async () => {
    const long = { truth: lines(120), duration: 120, readMs: () => 100 };
    const player = hls((to) => to.onSuccess({ data: '', code: 200 }));
    const spawned: number[] = [];
    // From the first read on, or later, when both models are at it.
    for (const guardedAfter of [undefined, 0, 6, 7, 8, 9]) {
      const film = { ...long, guardedAfter };
      const { run, log, states } = start(film, { quality: 'balanced' }, 0, false, player);
      const { text } = await settle(run);
      expect(text.match(/-->/g)).toHaveLength(long.truth.length);
      expect(states.at(-1)).toMatchObject({ state: 'complete' });
      expect(log.terminated).toBe(log.spawned);
      spawned.push(log.spawned);
    }
    // One audio worker took the place of the other, whoever was refused.
    const [free = 0, ...refused] = spawned;
    expect(new Set(refused)).toEqual(new Set([free + 1]));
  });

  it('is let go of at once when the viewer leaves while the player is asked', async () => {
    const stop = new AbortController();
    const { spawn, log } = fakeSpawn({
      truth: lines(120),
      duration: 120,
      guardedAfter: 4,
      audioHang: 'through the page',
    });
    const media = fakeMedia(0, 120);
    const req = { media, player: hls(() => {}), config: config(), signal: stop.signal };
    const run = new Subbot(req, { ...DEPS, spawn }).run();
    await until(() => log.reads.length === 5);
    await pass(100);
    const from = performance.now();
    stop.abort();
    await expect(settle(run)).rejects.toMatchObject({ code: 'aborted' });
    expect(performance.now() - from).toBeLessThan(100);
  });

  it('is not asked again for sound the browser cannot play', async () => {
    const { run, log } = start(
      { ...film, audioError: 'unsupported_codec' },
      {},
      0,
      false,
      hls(() => {}),
    );
    await expect(settle(run)).rejects.toMatchObject({ code: 'unsupported_codec' });
    // The model's worker, and one for the audio.
    expect(log.spawned).toBe(2);
  });
});

describe('failure', () => {
  it('rejects with the audio error and stops every worker', async () => {
    const { run, log } = start({ truth: [], duration: 10, audioError: 'unsupported_codec' });
    await expect(settle(run)).rejects.toMatchObject({ code: 'unsupported_codec' });
    expect(log.terminated).toBe(log.spawned);
  });

  it('rejects with an engine error that comes while the audio is still opening', async () => {
    const { run, log, states } = start({
      truth: [],
      duration: 10,
      audioHang: true,
      asrError: 'unsafe-eval is not allowed',
    });
    await expect(settle(run)).rejects.toThrow('unsafe-eval is not allowed');
    expect(states.at(-1)).toMatchObject({ state: 'error' });
    expect(log.terminated).toBe(log.spawned);
  });

  it('stops when another video is put in the element', async () => {
    const { run, media, log } = start({
      truth: lines(60),
      duration: 60,
      msPerSec: { 'tiny-q8_0': 200 },
    });
    await until(() => log.windows.length === 1);
    media.play('https://x.test/a.mp4');
    media.play('https://x.test/b.mp4');
    await expect(settle(run)).rejects.toMatchObject({ code: 'aborted' });
    expect(log.terminated).toBe(log.spawned);
  });

  describe('on another soundtrack', () => {
    /** hls.js, which the viewer picks a soundtrack in, on a film with a Spanish one. */
    function film(fake: Partial<FakeOptions> = {}, over: Partial<TranscribeRequest> = {}) {
      const hls = {
        url: 'https://x.test/a.m3u8',
        levels: [],
        on: () => {},
        audioTracks: [{ name: 'Original' }, { name: 'Doblaje' }, { name: 'Descriptive' }],
        audioTrack: 0,
      };
      const dubs = { Doblaje: lines(120).map((l) => ({ ...l, text: `línea a ${l.t0}` })) };
      const all: FakeOptions = { truth: lines(120), dubs, duration: 120, ...fake };
      const { spawn, log } = fakeSpawn(all);
      const again = vi.fn();
      const media = fakeMedia(0, 120);
      const bot = new Subbot(
        { media, player: hls, config: config(), again, ...over },
        { ...DEPS, spawn },
      );
      return { hls, log, again, media, fake: all, run: bot.run() };
    }

    it('reads the one the viewer listens to, and starts over when they change it', async () => {
      const { hls, log, again, run } = film({ msPerSec: { 'tiny-q8_0': 100 } });
      await until(() => log.windows.length > 3);
      hls.audioTrack = 1;
      const { text } = await settle(run);
      expect(log.opens.map((o) => o.sound?.name)).toEqual(['Original', 'Doblaje']);
      expect(text).toContain('línea a 0.5\n');
      expect(text.match(/línea/g)).toHaveLength(lines(120).length);
      // Nothing of what was heard of the first one, nor of what was on its way.
      expect(text).not.toContain('line');
      expect(again).not.toHaveBeenCalled();
    });

    it.each([8, 4])('has the bigger model for its language do it, on %i cores', async (cores) => {
      vi.stubGlobal('navigator', { hardwareConcurrency: cores, deviceMemory: 8 });
      const { hls, log, run } = film(
        { msPerSec: { parakeet: 100 }, suffix: { 'base-q8_0': ' better' } },
        { config: config({ quality: 'balanced' }) },
      );
      await until(() => log.windows.some((w) => w.model === 'parakeet' && w.done));
      hls.audioTrack = 1;
      const { text } = await settle(run);
      expect(text.match(/línea a .* better\n/g)).toHaveLength(lines(120).length);
      expect(text).not.toContain('line');
      expect(log.terminated).toBe(log.spawned);
    });

    it('waits for the sound of the other one as long as for any', async () => {
      const { hls, log, fake, run } = film({ msPerSec: { 'tiny-q8_0': 100 } });
      await until(() => log.windows.length > 3);
      hls.audioTrack = 1;
      await until(() => log.opens.length > 1);
      fake.badReads = log.reads.length + 6;
      const { text } = await settle(run);
      expect(text.match(/línea/g)).toHaveLength(lines(120).length);
    });

    it('does so too when the small model fails that came back for the old one', async () => {
      const told = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubGlobal('navigator', { hardwareConcurrency: 4, deviceMemory: 8 });
      const loads = () => log.models.filter((m) => m === 'tiny-q8_0').length;
      const { hls, log, run } = film(
        {
          // It comes back once more for what the other bigger one gets lost in.
          bad: (model, t0) => {
            if (model !== 'tiny-q8_0') return t0 > 60 && t0 < 75 && 'lost';
            return loads() === 2 && 'fails';
          },
        },
        { config: config({ quality: 'balanced' }) },
      );
      await until(() => loads() === 2);
      hls.audioTrack = 1;
      const { text } = await settle(run);
      expect(text.match(/línea/g)).toHaveLength(lines(120).length);
      expect(told).toHaveBeenCalled();
      expect(log.terminated).toBe(log.spawned);
      told.mockRestore();
    });

    it('does without a model for it that would have to be downloaded again', async () => {
      const { hls, log, run } = film(
        { noStore: true, lang: (t) => (t < 40 ? 'en' : 'es') },
        { config: config({ quality: 'balanced' }) },
      );
      await until(() => log.models.includes('base-q8_0'));
      hls.audioTrack = 1;
      await settle(run);
      expect(log.models.filter((m) => m === 'parakeet')).toHaveLength(1);
    });

    it('does so too while a window of the old one is being read', async () => {
      const { hls, log, run } = film({ readMs: (t0) => (t0 > 20 ? 4000 : 1) });
      await until(() => log.reads.some(([t0]) => t0 > 20));
      hls.audioTrack = 1;
      const { text } = await settle(run);
      expect(text.match(/línea/g)).toHaveLength(lines(120).length);
      expect(text).not.toContain('line');
    });

    it('goes on when the other one is the same', async () => {
      const { hls, log, run } = film({ msPerSec: { 'tiny-q8_0': 100 } });
      await until(() => log.windows.length > 3);
      // Not in the stream as it is read: its default one is, which it has.
      hls.audioTrack = 2;
      await until(() => log.opens.length === 2);
      await pass(3000);
      const { text } = await settle(run);
      expect(text.match(/line at/g)).toHaveLength(lines(120).length);
      expect(log.windows.filter((w) => w.t0 < 1)).toHaveLength(1);
      expect(log.opens).toHaveLength(2);
      expect(log.terminated).toBe(log.spawned);
    });

    it('keeps the one it has when the other one cannot be read', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { hls, log, run } = film({ msPerSec: { 'tiny-q8_0': 100 }, badDub: 'Doblaje' });
      await until(() => log.windows.length > 3);
      hls.audioTrack = 1;
      const { text } = await settle(run);
      expect(text.match(/line at/g)).toHaveLength(lines(120).length);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(log.opens).toHaveLength(2);
    });

    it('waits for the answer of a lookup, and then tells whoever has the file', async () => {
      let answer = () => {};
      const identify = vi.fn(async () => null);
      identify.mockReturnValueOnce(new Promise((ok) => (answer = () => ok(null))));
      const { hls, again, run } = film({}, { identify });
      await pass(20_000);
      hls.audioTrack = 1;
      await pass(5000);
      answer();
      expect((await settle(run)).text.match(/line at/g)).toHaveLength(lines(120).length);
      await pass(5000);
      expect(again).toHaveBeenCalledTimes(1);
    });

    it('tells whoever has the file when they change it after the end, once', async () => {
      stubCue();
      const { hls, log, again, media, run } = film();
      await settle(run);
      // Its own track goes when the player had time to show the file.
      const track = media.textTracks[0] as unknown as { mode: string; cues: unknown[] };
      expect([track.mode, track.cues.length]).toEqual(['showing', lines(120).length]);
      await pass(3000);
      expect([track.mode, track.cues.length]).toEqual(['disabled', 0]);
      await pass(5000);
      expect(again).not.toHaveBeenCalled();
      hls.audioTrack = 2;
      await pass(5000);
      expect(again).not.toHaveBeenCalled();
      hls.audioTrack = 1;
      await pass(5000);
      hls.audioTrack = 0;
      await pass(5000);
      expect(again).toHaveBeenCalledTimes(1);
      expect(log.terminated).toBe(log.spawned);
      // A page that asked for nothing of the kind keeps its lines.
      const own = film({}, { again: undefined });
      await settle(own.run);
      own.hls.audioTrack = 1;
      await pass(5000);
      expect(own.log.opens).toHaveLength(1);
    });

    it('takes the old lines away at once when they change it right after the end', async () => {
      stubCue();
      const { hls, again, media, run } = film();
      await settle(run);
      hls.audioTrack = 1;
      while (!again.mock.calls.length) await pass(100);
      expect(media.textTracks[0]).toMatchObject({ mode: 'disabled', cues: [] });
    });

    it("leaves a corpus file in the viewer's own language on for any soundtrack", async () => {
      const found = (sub_id: number) => ({
        text: 'WEBVTT\n\n00:00.500 --> 00:01.900\nhallo\n',
        format: 'vtt' as const,
        identified: {
          sub_id,
          matched_sub_id: 7,
          imdb_id: 'tt1727587',
          season: 0,
          episode: 0,
          lang: 'de',
          shift_ms: 0,
        },
      });
      for (const [shown, times] of [
        [9, 0],
        [7, 1],
      ] as const) {
        const { hls, again, run } = film({}, { identify: async () => found(shown) });
        expect((await settle(run)).identified?.sub_id).toBe(shown);
        hls.audioTrack = 1;
        await pass(5000);
        expect(again).toHaveBeenCalledTimes(times);
      }
    });

    it('takes the one in the language the page names, whatever the viewer listens to', async () => {
      const { hls, log, run } = film({}, { config: config({ language: 'es' }) });
      hls.audioTrack = 1;
      await settle(run);
      expect(log.opens).toMatchObject([{ sound: { lang: 'es' } }]);
    });
  });

  it('draws the lines itself under a player that turns its track off on every change', async () => {
    stubCue();
    const el = () => ({ style: {}, textContent: '', append() {}, setAttribute() {}, remove() {} });
    const overlay = el();
    vi.stubGlobal('document', { createElement: () => overlay });
    vi.stubGlobal('getComputedStyle', () => ({ position: 'relative' }));
    const media = Object.assign(fakeMedia(1, 10), { parentElement: el() });
    let turned = 0;
    media.textTracks.addEventListener('change', () => {
      const t = media.textTracks[0];
      if (t?.mode !== 'disabled' && turned++ < 50) (t as TextTrack).mode = 'disabled';
    });
    const { spawn } = fakeSpawn({ truth: lines(10), duration: 10 });
    const bot = new Subbot({ media, config: config({ status: false }) }, { ...DEPS, spawn });
    await settle(bot.run());
    await pass(500);
    expect(overlay.textContent).toBe('line at 0.5');
    // Once when it was shown, once when the lines were drawn: not for ever.
    expect(turned).toBe(2);
  });

  it('leaves the drawing to a host that does it, and adds nothing to the video', async () => {
    stubCue();
    const media = fakeMedia(0, 10);
    const { spawn } = fakeSpawn({ truth: lines(10), duration: 10 });
    let drawn: string[] = [];
    const draw = (cues: Array<{ text: string }>) => {
      drawn = cues.map((c) => c.text);
    };
    await settle(new Subbot({ media, config: config() }, { ...DEPS, spawn, draw }).run());
    expect(drawn).toHaveLength(lines(10).length);
    expect(media.textTracks).toHaveLength(0);
  });

  it('is cancelled by the signal', async () => {
    const ac = new AbortController();
    const { spawn, log } = fakeSpawn({
      truth: lines(60),
      duration: 60,
      msPerSec: { 'tiny-q8_0': 200 },
    });
    const bot = new Subbot(
      { media: fakeMedia(0, 60), config: config(), signal: ac.signal },
      { ...DEPS, spawn },
    );
    const run = bot.run();
    await until(() => log.windows.length === 1);
    ac.abort();
    await expect(settle(run)).rejects.toMatchObject({ code: 'aborted' });
    expect(log.terminated).toBe(log.spawned);
  });
});
