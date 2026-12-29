import type { WorkerLike } from '@subtitledb/subbot';
import { afterEach, expect, it, vi } from 'vitest';
import { isLive } from '../src/live.js';
import { load, sourceOf } from '../src/source.js';

/** Workers that open any playlist, and ask the page for one piece of it when read from. */
function workers(duration: number) {
  const made: { posted: { type: string; ask?: unknown }[]; ended: boolean }[] = [];
  const spawn = () => {
    const it = { posted: [] as { type: string; ask?: unknown }[], ended: false };
    made.push(it);
    const w: WorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(m) {
        const { type } = m as { type: string };
        it.posted.push(m as { type: string });
        const say = (data: unknown) => queueMicrotask(() => w.onmessage?.({ data }));
        if (type === 'init')
          say({ type: 'opened', duration, codec: {}, container: 'hls', sound: '' });
        if (type === 'read')
          say({
            type: 'fetch',
            n: 7,
            url: 'https://cdn.test/s1.ts',
            range: [10, 20],
            what: 'media',
          });
      },
      terminate() {
        it.ended = true;
      },
    };
    return w;
  };
  return { made, spawn };
}

const video = { currentSrc: 'blob:x', src: '', duration: 600 } as HTMLVideoElement;
const page = (...urls: string[]) => vi.stubGlobal('__tsdb', { streams: () => urls });
const tick = () => new Promise((ok) => setTimeout(ok, 5));

afterEach(() => vi.unstubAllGlobals());

it('opens a playlist once, and has the page load what its player loads', async () => {
  page('https://cdn.test/a.m3u8');
  const asked = vi.fn(async () => new Response(new Uint8Array(10), { status: 206 }));
  vi.stubGlobal('fetch', asked);
  const { made, spawn } = workers(600.4);
  const from = await sourceOf(video, spawn, new AbortController().signal);
  expect(from.asPlayed).toBe(false);
  expect(made[0]?.posted[0]).toMatchObject({ type: 'init', ask: 'first' });

  // Whoever wants it opened has it at once, from the same worker.
  const w = from.open?.();
  const heard: unknown[] = [];
  if (w) w.onmessage = (e) => heard.push(e.data);
  w?.postMessage({ type: 'init', role: 'audio', source: { kind: 'url', url: 'blob:x' } });
  await tick();
  expect(heard).toEqual([expect.objectContaining({ type: 'opened', duration: 600.4 })]);
  expect(made).toHaveLength(1);
  expect(made[0]?.posted).toHaveLength(1);
  // And only once.
  expect(from.open?.()).toBeNull();

  w?.postMessage({ type: 'read', id: 1, t0: 0, t1: 5 });
  await tick();
  expect(asked).toHaveBeenCalledWith(
    'https://cdn.test/s1.ts',
    expect.objectContaining({ headers: { range: 'bytes=10-19' } }),
  );
  expect(made[0]?.posted.at(-1)).toMatchObject({ type: 'fetched', n: 7, answer: { status: 206 } });
  expect(heard).toHaveLength(1);
});

it('leaves a request to the worker where the page may not have the answer', async () => {
  page('https://cdn.test/a.m3u8');
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
  const { made, spawn } = workers(600);
  const from = await sourceOf(video, spawn, new AbortController().signal);
  from.open?.()?.postMessage({ type: 'read', id: 1, t0: 0, t1: 5 });
  await tick();
  expect(made[0]?.posted.at(-1)).toMatchObject({ type: 'fetched', n: 7, answer: null });
});

it('stops the worker of another film, and one that nobody took', async () => {
  page('https://cdn.test/ad.m3u8');
  const ad = workers(30);
  vi.stubGlobal('window', { postMessage: () => {} });
  const stop = new AbortController();
  const none = sourceOf(video, ad.spawn, stop.signal);
  none.catch(() => {});
  await tick();
  expect(ad.made[0]?.ended).toBe(true);

  const film = workers(600);
  await sourceOf(video, film.spawn, stop.signal);
  expect(film.made[0]?.ended).toBe(false);
  stop.abort();
  expect(film.made[0]?.ended).toBe(true);
});

/** tap.ts on the page, with a player that feeds its video. */
const tapped = () =>
  vi.stubGlobal('window', {
    postMessage: (_: unknown, __: string, [port]: MessagePort[]) =>
      port?.postMessage({ is: 'fed' }),
  });

it('hears a broadcast from its player, without a look at its playlist', async () => {
  page('https://cdn.test/a.m3u8');
  tapped();
  const { made, spawn } = workers(600);
  const endless = { ...video, duration: Number.POSITIVE_INFINITY } as HTMLVideoElement;
  const now = vi.spyOn(performance, 'now').mockReturnValue(1000);
  expect(isLive(endless)).toBe(false);
  now.mockReturnValue(5000);
  const from = await sourceOf(endless, spawn, new AbortController().signal);
  now.mockRestore();
  expect(from).toMatchObject({ asPlayed: true, live: true });
  expect(made).toHaveLength(0);
  expect(await from.feed?.()).toMatchObject({ kind: 'fed', live: true });
});

it('knows a broadcast by its playlist too, where the player has not shown it yet', async () => {
  page('https://cdn.test/a.m3u8');
  tapped();
  const w: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage: () =>
      queueMicrotask(() =>
        w.onmessage?.({
          data: { type: 'error', message: 'live HLS streams cannot be transcribed ahead' },
        }),
      ),
    terminate() {},
  };
  const from = await sourceOf(video, () => w, new AbortController().signal);
  expect(from).toMatchObject({ asPlayed: true, live: true });
});

it('waits for a player that has no sound yet, as it starts or after an ad', async () => {
  page();
  const said = ['none', 'none', 'fed'];
  const asked: string[] = [];
  vi.stubGlobal('window', {
    postMessage(m: { src: string }, _: string, [port]: MessagePort[]) {
      asked.push(m.src);
      port?.postMessage({ is: said.shift() });
    },
  });
  const player = { ...video, currentSrc: 'blob:ad' };
  setTimeout(() => {
    player.currentSrc = 'blob:film';
  }, 100);
  const from = await sourceOf(
    player as HTMLVideoElement,
    workers(1).spawn,
    new AbortController().signal,
  );
  expect(from.asPlayed).toBe(true);
  expect(asked).toEqual(['blob:ad', 'blob:film', 'blob:film']);
});

it('leaves what is in the network of the viewer to the worker, also when it is sent there', async () => {
  const asked = vi.fn(async (url: string) => {
    const r = new Response('x');
    Object.defineProperty(r, 'url', { value: /away/.test(url) ? 'http://192.168.1.1/a' : url });
    return r;
  });
  vi.stubGlobal('fetch', asked);
  vi.stubGlobal('self', { origin: 'https://films.test' });
  await expect(load('http://192.168.1.1/seg.ts', null)).rejects.toThrow('for the worker');
  expect(asked).not.toHaveBeenCalled();
  await expect(load('https://cdn.test/away.ts', null)).rejects.toThrow('for the worker');
  expect((await load('https://cdn.test/seg.ts', null)).status).toBe(200);
  // A page that is there itself may.
  vi.stubGlobal('self', { origin: 'http://localhost:8080' });
  expect((await load('http://localhost:8080/seg.ts', null)).status).toBe(200);
});
