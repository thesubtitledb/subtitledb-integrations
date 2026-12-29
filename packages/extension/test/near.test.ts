import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error build.mjs is plain JavaScript.
import { bundle } from '../build.mjs';
import { allowedNear, farFetch, isNear } from '../src/near.js';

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

it('allows all to a page that is there, and to another only what its video plays from', () => {
  expect(allowedNear('http://192.168.1.5:8096', playing(''))).toBe('*');
  expect(allowedNear('https://example.com', playing('http://127.0.0.1:11470/a.mp4'))).toBe(
    '127.0.0.1',
  );
  expect(allowedNear('https://example.com', playing('http://127.0.0.1:11470/a.mp4', 0))).toBe('');
  expect(allowedNear('https://example.com', playing('https://cdn.example/a.mp4'))).toBe('');
  expect(allowedNear('null', playing('blob:https://example.com/1'))).toBe('');
});

describe('a request', () => {
  const answers = (res: Partial<Response>) => vi.fn(async () => res as Response);

  it('goes out to the internet, to the extension’s own files and to what is allowed', async () => {
    const ask = answers({ redirected: false });
    const far = farFetch('127.0.0.1', ask);
    for (const url of [
      'https://cdn.example/a.ts',
      'chrome-extension://abcdefgh/subbot.wasm',
      'http://127.0.0.1:11470/a.mp4',
    ])
      await far(url);
    expect(ask).toHaveBeenCalledTimes(3);
    await expect(far('http://127.0.0.2/')).rejects.toThrow(TypeError);
    await farFetch('*', ask)('http://192.168.1.1/');
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('is not read when it was sent on into the viewer’s network', async () => {
    const cancel = vi.fn(async () => {});
    const body = { cancel } as unknown as ReadableStream<Uint8Array<ArrayBuffer>>;
    const ask = answers({ redirected: true, url: 'http://192.168.1.1/', body });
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
  });
});
