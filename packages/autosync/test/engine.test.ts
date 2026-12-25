import type { SyncRequest } from '@subtitledb/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerLike } from '../../subbot/src/workers.js';
import { type FakeOptions, fakeMedia, fakeSpawn } from '../../subbot/test/fake-workers.js';
import type { Span } from '../src/align.js';
import { runSync, syncFile } from '../src/index.js';
import { film, linesFor, srt } from './film.js';

const { speech, duration } = film(40);
const lines = linesFor(speech);
/** The film's subtitle, `by` seconds too late. */
const late = (by: number) => srt(lines.map(([a, b]) => [a + by, b + by]));

function setup(more: Partial<FakeOptions> = {}, request: Partial<SyncRequest> = {}) {
  const truth = speech.map(([t0, t1]) => ({ t0, t1, text: '' }));
  const { spawn, log } = fakeSpawn({ truth, duration, ...more });
  const deps = { workerUrl: '', wasmUrl: 'subbot.wasm', spawn };
  const media = fakeMedia();
  const run = (text: string, extra: Partial<SyncRequest> = {}) =>
    runSync({ media, text, format: 'srt', config: {}, ...request, ...extra }, deps);
  return { run, log, deps, media };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('auto sync', () => {
  it('moves a file, stops its workers, and hears nothing twice for the next one', async () => {
    const { run, log } = setup();
    const early: string[] = [];
    const r = await run(late(4), { early: (text) => early.push(text) });
    expect(r).toMatchObject({ status: 'moved', rate: 1, by: 'speech' });
    expect(Math.abs(r.offsetMs + 4000)).toBeLessThan(200);
    expect(r.heard).toBeGreaterThan(0);
    // The lines were on the page before the film was checked for cuts, and stayed there.
    expect(early).toEqual([r.text]);
    expect(log.terminated).toBe(log.spawned);
    // A host that would send all of a film for a part of it is refused.
    expect(log.opens).toEqual([expect.objectContaining({ parts: true })]);

    // The next one is compared with the lines of the first, whose place is known now.
    const { spawned } = log;
    const next = { by: 'reference', heard: 0 };
    expect(await run(late(0))).toMatchObject({ ...next, status: 'on-time', text: late(0) });
    expect(log.spawned).toBe(spawned);
  });

  it('goes by what it heard, and not by a file whose place is not known', async () => {
    const { run, log, media } = setup();
    const other = srt(linesFor(film(40, 9).speech));
    const said = await run(other);
    expect(said).toMatchObject({ status: 'other-film', text: other, by: 'speech' });
    expect(said.heard).toBeGreaterThan(0);
    const { spawned } = log;
    expect(await run(late(4))).toMatchObject({ status: 'moved', by: 'speech', heard: 0 });
    expect(log.spawned).toBe(spawned);
    // And nothing of that holds for another film.
    (media as { currentSrc: string }).currentSrc = 'https://x.test/b.mp4';
    const there = await run(late(4));
    expect(there).toMatchObject({ status: 'moved', by: 'speech' });
    expect(there.heard).toBeGreaterThan(0);
  });

  it('listens after all when the last file says nothing of this one', async () => {
    const { run } = setup();
    // The film's subtitle in two files, as some come.
    const half = (from: number, to: number) =>
      srt(lines.flatMap(([a, b]) => (a > from && a < to ? [[a + 4, b + 4] as const] : [])));
    expect(await run(half(0, 1200))).toMatchObject({ status: 'moved', by: 'speech' });
    const second = await run(half(1200, 2400));
    expect(second).toMatchObject({ status: 'moved', by: 'speech' });
    expect(Math.abs(second.offsetMs + 4000)).toBeLessThan(200);
  });

  it('listens once for all files that are compared at a time', async () => {
    const { run, log } = setup();
    const all = await Promise.all([run(late(4)), run(late(-6)), run(late(0))]);
    expect(all.map((r) => r.status)).toEqual(['moved', 'moved', 'on-time']);
    expect(log).toMatchObject({ spawned: 2, terminated: 2 });
    // Not one stretch twice.
    expect(new Set(log.reads.map(([from]) => from)).size).toBe(log.reads.length);
  });

  it('has the page ask for the sound when the host answers no worker', async () => {
    const guarded = 'https://x.test/a.mp4';
    const asked = vi.fn(async () => new Response('sound'));
    vi.stubGlobal('fetch', asked);
    const { run } = setup({ guarded });
    expect((await run(late(4))).status).toBe('moved');
    expect(asked).toHaveBeenCalled();
  });

  it('does not take what is missing in the stream for silence', async () => {
    const { deps, media } = setup();
    // Of each stretch only the beginning comes, as from a stream with holes.
    const spawn = (): WorkerLike => {
      const w = deps.spawn();
      const some = (m: { pcm?: Int16Array }) =>
        m.pcm ? { ...m, pcm: m.pcm.subarray(0, m.pcm.length * 0.4) } : m;
      return {
        postMessage: (m) => w.postMessage(m),
        terminate: () => w.terminate(),
        onerror: null,
        get onmessage() {
          return w.onmessage;
        },
        set onmessage(fn) {
          w.onmessage = ({ data }) => fn?.({ data: some(data as object) });
        },
      };
    };
    const req = { media, text: late(4), format: 'srt', config: {} };
    const r = await runSync(req, { ...deps, spawn });
    expect(r.status).toBe('moved');
    expect(Math.abs(r.offsetMs + 4000)).toBeLessThan(200);
  });

  it('says why when it cannot, and leaves the file as it came', async () => {
    const text = late(4);
    const deaf = await setup({ audioError: 'unsupported_codec' }).run(text);
    expect(deaf).toMatchObject({ status: 'failed', text, error: { code: 'unsupported_codec' } });
    // As dash.js does before it is given a film.
    const getSource = () => {
      throw new Error('no source yet');
    };
    const empty = await setup().run(text, { player: { getSource, attachSource() {} } });
    expect(empty).toMatchObject({ status: 'failed', error: { message: 'no source yet' } });
    const { run, log } = setup({ truth: [] });
    expect(await run(text)).toMatchObject({ status: 'unsure', text, offsetMs: 0 });
    expect(log.terminated).toBe(log.spawned);
    // The same lines again: they are no proof of themselves.
    expect((await run(text)).status).toBe('unsure');
  });

  it('gives up on a host that says nothing, and starts afresh after a dead worker', async () => {
    vi.useFakeTimers();
    const silent = setup({ audioHang: true }).run(late(4));
    await vi.advanceTimersByTimeAsync(250_000);
    expect(await silent).toMatchObject({ status: 'failed', error: { code: 'audio_unreadable' } });
    vi.useRealTimers();

    const { log, deps, media } = setup();
    let dies = true;
    const spawn = () => {
      const w = deps.spawn();
      if (dies) setTimeout(() => w.onerror?.({ message: 'killed' }), 2);
      return w;
    };
    const run = () =>
      runSync({ media, text: late(4), format: 'srt', config: {} }, { ...deps, spawn });
    expect(await run()).toMatchObject({ status: 'failed', error: { message: 'killed' } });
    dies = false;
    expect((await run()).status).toBe('moved');
    expect(log.terminated).toBe(log.spawned);
  });

  it('ends when the page plays another film', async () => {
    // The way through the page is opened and stopped with nobody left to ask for sound: a
    // rejection that nobody hears of fails the test run.
    vi.stubGlobal('fetch', async () => new Response('sound'));
    for (const how of [{}, { guarded: 'https://x.test/a.mp4' }]) {
      const { run, log, media } = setup(how);
      const running = run(late(4));
      (media as { currentSrc: string }).currentSrc = 'https://x.test/b.mp4';
      expect(await running).toMatchObject({ status: 'failed', error: { code: 'aborted' } });
      expect(log.terminated).toBe(log.spawned);
    }
  });

  it('stops at once when the page is done with it', async () => {
    const stop = new AbortController();
    const { run, log } = setup({}, { signal: stop.signal });
    const running = run(late(4));
    setTimeout(() => stop.abort(new Error('gone')), 5);
    await expect(running).rejects.toThrow('gone');
    expect(log.terminated).toBe(log.spawned);
  });

  it('gives a file made at another speed the times of the film', async () => {
    const faster = 23.976 / 25;
    const r = await setup().run(srt(lines.map(([a, b]) => [a * faster, b * faster])));
    expect(r).toMatchObject({ status: 'moved' });
    expect(r.rate).toBeCloseTo(1 / faster, 3);
    const [from, to] = (r.text.match(/(\d\d):(\d\d):(\d\d),(\d+)/g) ?? []).slice(-2).map((t) => {
      const [h = 0, m = 0, s = 0, ms = 0] = t.split(/[:,]/).map(Number);
      return 3600 * h + 60 * m + s + ms / 1000;
    }) as [number, number];
    const [a, b] = lines.at(-1) as Span;
    expect(Math.abs(from - a)).toBeLessThan(0.3);
    expect(to - from).toBeCloseTo(b - a, 2);
  });

  it('takes out the lines of a scene that this film does not have, and counts them', async () => {
    const [cut, gap] = [1200, 60];
    const scene = Array.from({ length: 10 }, (_, i) => [cut + 6 * i, cut + 6 * i + 3] as const);
    const kept = lines.map(([a, b]) =>
      a > cut ? ([a + gap, b + gap] as const) : ([a, b] as const),
    );
    const text = srt([...kept, ...scene].sort(([a], [b]) => a - b) as [number, number][]);
    const r = await setup().run(text);
    expect(r).toMatchObject({ status: 'moved', rate: 1 });
    const [before, after] = r.parts ?? [];
    expect(Math.abs(before?.offsetMs ?? Number.NaN)).toBeLessThan(200);
    expect(Math.abs((after?.offsetMs ?? Number.NaN) + gap * 1000)).toBeLessThan(200);
    const cues = (t: string) => t.split('-->').length - 1;
    expect(r.removed).toBe(cues(text) - cues(r.text));
    // Those of the scene, and hardly any beside it.
    expect(r.removed).toBeGreaterThan(5);
    expect(r.removed).toBeLessThan(20);
  });

  it('goes by a subtitle that is on time when there is one, without any sound', async () => {
    const { run, log } = setup();
    // In another language: its lines are cut in other places.
    const reference = srt(linesFor(speech, 7).filter((_, i) => i % 5));
    const r = await run(late(-15), { config: { reference } });
    expect(r).toMatchObject({ status: 'moved', by: 'reference', heard: 0 });
    expect(Math.abs(r.offsetMs - 15_000)).toBeLessThan(200);
    expect(log.spawned).toBe(0);
  });
});

describe('a file of the page', () => {
  const track = () => ({ src: 'https://x.test/film.srt', track: {} });

  it('comes back as WebVTT, and its track shows the moved lines', async () => {
    vi.stubGlobal('fetch', async () => new Response(late(4)));
    const { deps, media } = setup();
    const file = track();
    const r = await syncFile({ media, config: {}, file: file as never }, deps);
    expect(r).toMatchObject({ status: 'moved', format: 'vtt' });
    expect(r.text).toMatch(/^WEBVTT/);
    expect(file.src).toMatch(/^blob:/);
  });

  it('is not put back when the page has moved on', async () => {
    vi.stubGlobal('fetch', async () => new Response(late(4)));
    const { deps, media } = setup();
    const file = track();
    const running = syncFile({ media, config: {}, file: file as never }, deps);
    file.src = 'https://x.test/next.srt';
    expect((await running).status).toBe('moved');
    expect(file.src).toBe('https://x.test/next.srt');
  });

  it('that cannot be compared or read says why, and is still WebVTT when it can be', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
    const { deps, media } = setup({ audioError: 'unsupported_codec' });
    const ask = (file: unknown, player?: unknown) =>
      syncFile({ media, player, config: {}, file: file as never }, deps);
    // As dash.js does before it is given a film.
    const getSource = () => {
      throw new Error('no source yet');
    };
    for (const player of [undefined, { getSource, attachSource() {} }]) {
      const deaf = await ask(late(4), player);
      expect(deaf).toMatchObject({ status: 'failed', format: 'vtt' });
      expect(deaf.text).toMatch(/^WEBVTT/);
    }
    const frames = '{1}{25}Hi\n{30}{50}Ho\n';
    expect(await ask(frames)).toMatchObject({ status: 'failed', text: frames });
    const gone = await ask('https://x.test/no.srt');
    expect(gone).toMatchObject({ status: 'failed', text: '' });
    expect(gone.error?.message).toContain('404');
    expect((await ask(null)).error?.message).toBe('no subtitle file was given');
  });
});
