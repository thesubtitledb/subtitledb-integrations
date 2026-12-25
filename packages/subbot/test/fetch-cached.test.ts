import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchCached, isCached } from '../src/asr/fetch-cached.js';

afterEach(() => vi.unstubAllGlobals());

/** A Cache API that finishes a write when told to. */
function stubCaches() {
  const held = new Map<string, Response>();
  let finish: () => void = () => {};
  const cache = {
    match: async (url: string) => held.get(url)?.clone(),
    put: (url: string, res: Response) =>
      new Promise<void>((resolve) => {
        finish = () => {
          held.set(url, res);
          resolve();
        };
      }),
  };
  vi.stubGlobal('caches', { open: async () => cache });
  return { finish: () => finish() };
}

const body = Uint8Array.from({ length: 5000 }, (_, i) => i % 251);
const answer = (headers: Record<string, string>) => {
  const fetchFn = vi.fn(async () => new Response(body, { headers }));
  vi.stubGlobal('fetch', fetchFn);
  return fetchFn;
};

describe('fetchCached', () => {
  it('hands the bytes over, stores them when told to, and says when that is done', async () => {
    const store = stubCaches();
    const asked = answer({ 'content-length': '5000' });
    const seen: Array<[number, number]> = [];
    const got = await fetchCached('https://m.test/a.bin', 'c', (l, t) => seen.push([l, t]));
    expect(got.bytes).toEqual(body);
    expect(seen.at(-1)).toEqual([5000, 5000]);
    let stored = false;
    const storing = got.store().then((kept) => {
      stored = kept;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(stored).toBe(false);
    expect(await isCached('https://m.test/a.bin', 'c')).toBe(false);
    store.finish();
    await storing;
    expect(await isCached('https://m.test/a.bin', 'c')).toBe(true);
    // The next one is from the store.
    const again = await fetchCached('https://m.test/a.bin', 'c');
    expect(again.bytes).toEqual(body);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('copes with no length, a wrong one, and no store at all', async () => {
    vi.stubGlobal('caches', undefined);
    vi.stubGlobal('setTimeout', (up: () => void) => queueMicrotask(up));
    for (const headers of [{}, { 'content-length': '10' }, { 'content-length': '9000' }]) {
      answer(headers as Record<string, string>);
      const got = await fetchCached('https://m.test/a.bin', 'c');
      expect(got.bytes).toEqual(body);
      expect(await got.store()).toBe(false);
    }
  });

  it('does not keep what is not all there, or not the file it should be', async () => {
    const store = stubCaches();
    vi.stubGlobal('setTimeout', (up: () => void) => queueMicrotask(up));
    answer({ 'content-length': '9000' });
    const short = await fetchCached('https://m.test/a.bin', 'c');
    expect(await short.store()).toBe(false);
    answer({ 'content-length': '5000' });
    const page = await fetchCached('https://m.test/a.bin', 'c', undefined, (b) => b[0] === 0x6c);
    expect(await page.store()).toBe(false);
    store.finish();
    expect(await isCached('https://m.test/a.bin', 'c')).toBe(false);
  });

  it('takes a file in the order it is wanted, and whole from a host that has no parts', async () => {
    const store = stubCaches();
    vi.stubGlobal('setTimeout', (up: () => void) => queueMicrotask(up));
    const url = 'https://m.test/a.bin';
    const parts: Array<[number, number]> = [
      [0, 100],
      [3000, 5000],
      [100, 2000],
      [2000, 3000],
    ];
    let asked: string[] = [];
    let hosts: string[] = [];
    let host = (from: number, to: number): Response => {
      const res = new Response(body.slice(from, to), {
        status: 206,
        headers: { 'content-range': `bytes ${from}-${to - 1}/5000` },
      });
      // Sent on to where the file is.
      return Object.defineProperties(res, {
        redirected: { value: hosts.at(-1) === url },
        url: { value: 'https://far.test/a' },
      });
    };
    vi.stubGlobal('fetch', async (at: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range') ?? 'all';
      asked.push(range);
      hosts.push(at);
      // Requests side by side wait for each other in the browser's own cache. One alone may use it.
      expect(init?.cache).toBe(range === 'all' ? undefined : 'no-store');
      const [from = 0, to = 4999] = range.match(/\d+/g)?.map(Number) ?? [];
      // One of them has no luck at first.
      if (from === 1600 && asked.filter((r) => r === range).length === 1)
        throw new TypeError('offline');
      return host(from, to + 1);
    });
    const get = () =>
      fetchCached(url, 'c', undefined, undefined, { size: 5000, parts, first: 3, piece: 1500 });
    const got = await get();
    const came = await Promise.all(got.parts ?? []);
    expect(came).toEqual(parts.map(([a, b]) => body.subarray(a, b)));
    expect(got.bytes).toEqual(body);
    // Four at a time, and then where the first ones were sent, but for what failed there. The
    // last part once the first three are in.
    const order = [0, 3000, 4500, 100, 1600, 1600, 2000];
    expect(asked).toEqual(order.map((n) => expect.stringContaining(`=${n}-`)));
    const far = 'https://far.test/a';
    expect(hosts).toEqual([url, url, url, url, far, url, far]);

    const whole = () => new Response(body, { headers: { 'content-length': '5000' } });
    const other = () =>
      new Response(body.slice(0, 100), {
        status: 206,
        headers: { 'content-range': 'bytes 0-99/7' },
      });
    for (const first of [whole, other]) {
      asked = [];
      hosts = [];
      host = () => (asked.at(-1) === 'all' ? whole() : first());
      const all = await get();
      expect(all.parts).toBeUndefined();
      expect(all.bytes).toEqual(body);
      // No more than the first four are asked for in vain.
      expect(asked.slice(0, 5).indexOf('all')).toBe(4);
      expect(asked).toHaveLength(5);
    }
    store.finish();
  });

  it('goes on from where the connection dropped, and gives up in the end', async () => {
    vi.stubGlobal('caches', undefined);
    const waits: number[] = [];
    vi.stubGlobal('setTimeout', (up: () => void, ms: number) => {
      waits.push(ms);
      queueMicrotask(up);
    });
    const asked: Array<string | null> = [];
    /** `body` from `at`, cut off after `n` bytes. */
    const broken = (at: number, n: number, status = 206) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (c) => c.enqueue(body.slice(at, at + n)),
          pull: (c) => c.error(new TypeError('network error')),
        }),
        { status, headers: { 'content-length': String(5000 - at) } },
      );
    let answers: Array<Response | Error> = [
      broken(0, 2000, 200),
      new TypeError('offline'),
      broken(2000, 1000),
      new Response(body.slice(3000), { status: 206 }),
    ];
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      asked.push(new Headers(init?.headers).get('range'));
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    });
    expect((await fetchCached('https://m.test/a.bin', 'c')).bytes).toEqual(body);
    expect(asked).toEqual([null, 'bytes=2000-', 'bytes=2000-', 'bytes=3000-']);
    // Longer each time that nothing came.
    expect(waits).toEqual([700, 1400, 700]);
    // A server without ranges starts over, and the bytes are still right.
    answers = [broken(0, 2000, 200), new Response(body, { headers: { 'content-length': '5000' } })];
    expect((await fetchCached('https://m.test/a.bin', 'c')).bytes).toEqual(body);
    // Cut short without a word from the connection.
    const short = { 'content-length': '5000' };
    answers = [
      new Response(body.slice(0, 2000), { headers: short }),
      new Response(body.slice(2000), { status: 206 }),
    ];
    expect((await fetchCached('https://m.test/a.bin', 'c')).bytes).toEqual(body);
    // A server that says there is no more: the length was wrong.
    answers = [
      new Response(body, { headers: { 'content-length': '9000' } }),
      new Response(null, { status: 416 }),
    ];
    expect((await fetchCached('https://m.test/a.bin', 'c')).bytes).toEqual(body);
    // It breaks off every hundred bytes, and each time it goes on it waits as after the first.
    waits.length = 0;
    answers = Array.from({ length: 50 }, (_, i) => broken(i * 100, 100, i ? 206 : 200));
    expect((await fetchCached('https://m.test/a.bin', 'c')).bytes).toEqual(body);
    expect(new Set(waits)).toEqual(new Set([700]));
    // Not a byte more, eight times in a row.
    answers = [broken(0, 9, 200), ...Array.from({ length: 9 }, () => new TypeError('offline'))];
    await expect(fetchCached('https://m.test/a.bin', 'c')).rejects.toThrow('offline');
    expect(answers).toHaveLength(2);
    // Nothing came at all: that is an answer, not a connection that dropped.
    answers = [new Response('no', { status: 404 }), new Response(body)];
    await expect(fetchCached('https://m.test/a.bin', 'c')).rejects.toThrow('answered 404');
    expect(answers).toHaveLength(1);
  });
});
