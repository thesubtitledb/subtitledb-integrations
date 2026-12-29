import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error build.mjs is plain JavaScript.
import { bundle } from '../build.mjs';
import { allowedNear, farFetch, isNear } from '../src/near.js';
import { readPlaylists, streams, watchStreams } from '../src/streams.js';

const host = (url: string) => new URL(url).hostname;
const playing = (currentSrc: string, readyState = 4) =>
  ({ currentSrc, readyState }) as HTMLVideoElement;

describe('what is in the viewer’s network', () => {
  it.each([
    'http://localhost/',
    'http://a.localhost:8080/',
    'http://router/',
    'http://printer.local/',
    'http://nas.lan./',
    'http://127.1/',
    'http://2130706433/',
    'http://0x7f.0.0.1/',
    'http://0.0.0.0/',
    'http://10.1.2.3/',
    'http://100.64.0.1/',
    'http://169.254.169.254/',
    'http://172.31.0.1/',
    'http://192.168.1.1/',
    'http://[::1]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://[::ffff:192.168.1.1]/',
  ])('%s is', (url) => expect(isNear(host(url))).toBe(true));

  it.each([
    'https://example.com/',
    'https://local.example.com/',
    'https://10.example.com/',
    'http://1.1.1.1/',
    'http://100.63.0.1/',
    'http://100.128.0.1/',
    'http://172.32.0.1/',
    'http://192.169.0.1/',
    'http://[2606:4700::1111]/',
    'http://[::ffff:1.1.1.1]/',
  ])('%s is not', (url) => expect(isNear(host(url))).toBe(false));
});

it('allows all to a page that is there, and to another only the hosts its player reads from', async () => {
  const local = 'http://127.0.0.1:11470/a.mp4';
  const page = 'https://example.com';
  const ask = vi.fn(async (_: unknown, init?: RequestInit) => {
    expect(init).toMatchObject({ mode: 'cors', headers: { range: 'bytes=0-0' } });
    return new Response();
  });
  const allowed = (origin: string, video: HTMLVideoElement, read: string[] = []) =>
    allowedNear(origin, video, read, ask as typeof fetch);
  expect(await allowed('http://192.168.1.5:8096', playing(''))).toBe('*');
  expect(await allowed(page, playing(local, 0))).toBe('');
  expect(await allowed(page, playing('https://cdn.example/a.mp4'))).toBe('');
  expect(await allowed('null', playing('blob:https://example.com/1'))).toBe('');
  expect(ask).not.toHaveBeenCalled();
  expect(await allowed(page, playing(local))).toBe('http://127.0.0.1:11470');
  // A player that feeds the video itself.
  const fed = playing('blob:https://example.com/1');
  const read = ['https://cdn.example/a.m3u8', 'http://nas:8096/a.m3u8', 'http://nas:8096/b.m3u8'];
  expect(await allowed(page, fed, read)).toBe('http://nas:8096');
  expect(await allowed(page, fed, read)).toBe('http://nas:8096');
  // Each is asked once.
  expect(ask).toHaveBeenCalledTimes(2);
});

it('does not allow a host that does not let the page read it', async () => {
  const ask = async () => {
    throw new TypeError('Failed to fetch');
  };
  const video = playing('http://192.168.1.1/a.mp4');
  expect(await allowedNear('https://example.com', video, [], ask)).toBe('');
});

it('asks http and https apart, a silent server once for all, and after a no again later', async () => {
  vi.useFakeTimers();
  const page = 'https://example.com';
  const video = playing('blob:https://example.com/1');
  // Port 443 says yes, port 80 nothing at all.
  const ask = vi.fn((url: string, init: RequestInit) =>
    url.startsWith('https:')
      ? Promise.resolve(new Response())
      : new Promise<Response>((_, no) =>
          init.signal?.addEventListener('abort', () => no(new DOMException('', 'AbortError'))),
        ),
  );
  const start = () =>
    allowedNear(page, video, ['https://box/a.m3u8', 'http://box/a.m3u8'], ask as typeof fetch);
  const both = Promise.all([start(), start()]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await both).toEqual(['https://box', 'https://box']);
  expect(ask).toHaveBeenCalledTimes(2);
  // Without another wait.
  expect(await start()).toBe('https://box');
  expect(ask).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(60_000);
  const later = start();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await later).toBe('https://box');
  expect(ask).toHaveBeenCalledTimes(3);
  vi.useRealTimers();
});

it('counts a playlist only when the page got to see its answer', () => {
  let tell = (_: unknown[]) => {};
  vi.stubGlobal('document', { addEventListener() {} });
  vi.stubGlobal(
    'PerformanceObserver',
    class {
      constructor(f: (list: { getEntries(): unknown[] }) => void) {
        tell = (entries) => f({ getEntries: () => entries });
      }
      observe() {}
    },
  );
  watchStreams();
  const url = (host: string) => `http://${host}/a.m3u8`;
  tell([
    { name: url('127.0.0.1:11470'), startTime: 1, responseStatus: 200 },
    { name: url('192.168.1.1'), startTime: 2, responseStatus: 0 },
  ]);
  expect(streams()).toHaveLength(2);
  expect(readPlaylists()).toEqual([url('127.0.0.1:11470')]);
  globalThis.__tsdbStreams = undefined;
  globalThis.__tsdbTurned = undefined;
  vi.unstubAllGlobals();
});

describe('a request', () => {
  const answers = (res: object) => vi.fn(async () => res as Response);

  it('goes out to the internet, to the extension’s own files and to what is allowed', async () => {
    // Without a header that says who may read it: Chrome asks for that in the name of nobody.
    const ask = answers(new Response());
    const far = farFetch('https://nas http://127.0.0.1:11470', ask);
    for (const url of [
      'https://cdn.example/a.ts',
      'chrome-extension://abcdefgh/subbot.wasm',
      'http://127.0.0.1:11470/a.mp4',
    ])
      await far(url);
    expect(ask).toHaveBeenCalledTimes(3);
    await expect(far('http://127.0.0.2:11470/')).rejects.toThrow(TypeError);
    await expect(far('http://127.0.0.1/')).rejects.toThrow(TypeError);
    // Another port, though neither address has one.
    await expect(far('http://nas/')).rejects.toThrow(TypeError);
    expect(ask).toHaveBeenCalledTimes(3);
    await farFetch('*', ask)('http://192.168.1.1/');
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('is not read when it was sent on into the viewer’s network', async () => {
    const cancel = vi.fn(async () => {});
    const ask = answers({ redirected: true, url: 'http://192.168.1.1/', body: { cancel } });
    await expect(farFetch('', ask)('https://example.com/')).rejects.toThrow('own network');
    expect(cancel).toHaveBeenCalled();
  });
});

describe('the worker, as it is built', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('asks for no key that a playlist has in the viewer’s network', async () => {
    const list = `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXT-X-KEY:METHOD=AES-128,URI="http://192.168.1.1/key"
#EXTINF:10,
https://cdn.example/0.ts
#EXT-X-ENDLIST
`;
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(url);
      if (url.includes('192.168.1.1')) done();
      return url.endsWith('.m3u8') ? new Response(list) : new Response(new Uint8Array(16));
    });
    const said: { type: string; message?: string }[] = [];
    let done = () => {};
    const over = new Promise<void>((ok) => {
      done = ok;
    });
    const self = {
      name: '',
      onmessage: null as ((e: { data: unknown }) => void) | null,
      postMessage(m: { type: string }) {
        said.push(m);
        if (m.type === 'error' || m.type === 'opened') done();
      },
    };
    vi.stubGlobal('self', self);
    const dir = await mkdtemp(join(tmpdir(), 'tsdb-worker-'));
    await bundle('chrome', dir);
    await import(pathToFileURL(join(dir, 'subbot-worker.js')).href);
    await rm(dir, { recursive: true, force: true });
    self.onmessage?.({
      data: {
        type: 'init',
        role: 'audio',
        source: { kind: 'hls', url: 'https://cdn.example/a.m3u8' },
      },
    });
    await over;
    expect(asked).toContain('https://cdn.example/0.ts');
    expect(asked.filter((u) => u.includes('192.168.1.1'))).toEqual([]);
    expect(said.at(-1)?.type).toBe('error');
  }, 30_000);
});
