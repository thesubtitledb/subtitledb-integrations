import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchCached, isCached } from '../src/asr/fetch-cached.js';
import { settle, steppedClock } from './clock.js';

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
    // Without room for either.
    const cache = { match: async () => undefined, put: () => Promise.reject(new Error('full')) };
    vi.stubGlobal('caches', { open: async () => cache });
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
    expect(await got.store()).toBe(false);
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
      expect(await all.store()).toBe(false);
      // No more than the first four are asked for in vain.
      expect(asked.slice(0, 5).indexOf('all')).toBe(4);
      expect(asked).toHaveLength(5);
    }
    // A piece that ends early, twice at the same byte.
    host = (from) =>
      new Response(body.slice(0, from ? 0 : 50), {
        status: 206,
        headers: { 'content-range': 'bytes 0-4999/5000' },
      });
    await expect((await get()).parts?.[0]).rejects.toMatchObject({ code: 'model_download' });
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
    const broken = (at: number, n: number, status = 206, headers = {}) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (c) => c.enqueue(body.slice(at, at + n)),
          pull: (c) => c.error(new TypeError('network error')),
        }),
        { status, headers: { 'content-length': String(5000 - at), ...headers } },
      );
    let answers: Array<Response | Error> = [
      broken(0, 2000, 200),
      new TypeError('offline'),
      broken(2000, 1000),
      new Response('busy', { status: 503 }),
      new Response(body.slice(3000), { status: 206 }),
    ];
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      asked.push(new Headers(init?.headers).get('range'));
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    });
    expect((await fetchCached('https://m.test/a.bin', 'c')).bytes).toEqual(body);
    const from = [2000, 2000, 3000, 3000].map((n) => `bytes=${n}-`);
    expect(asked).toEqual([null, ...from]);
    // Longer each time that nothing came.
    expect(waits).toEqual([700, 1400, 700, 1400]);
    // A server without ranges starts over, and the bytes are still right.
    answers = [broken(0, 2000, 200), new Response(body, { headers: { 'content-length': '5000' } })];
    expect((await fetchCached('https://m.test/a.bin', 'c')).bytes).toEqual(body);
    // What it told was the size on the wire, and more than that is here.
    const packed = { 'content-length': '1500', 'content-encoding': 'gzip' };
    answers = [broken(0, 2000, 200, packed), new Response(body.slice(2000), { status: 206 })];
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
    // A host that was never heard of: twice in all.
    answers = [new TypeError('offline'), new TypeError('offline'), new Response(body)];
    await expect(fetchCached('https://m.test/a.bin', 'c')).rejects.toThrow('offline');
    expect(answers).toHaveLength(1);
    // Nothing came at all: that is an answer, not a connection that dropped.
    answers = [new Response('no', { status: 404 }), new Response(body)];
    await expect(fetchCached('https://m.test/a.bin', 'c')).rejects.toThrow('answered 404');
    expect(answers).toHaveLength(1);
  });
});

describe('fetchCached, on a connection that goes silent', () => {
  const url = 'https://m.test/a.bin';
  let asked: string[] = [];
  let given: Array<AbortSignal | null | undefined> = [];
  /**
   * How much each request brings before that: not even an answer when it is null, and all of
   * the file, after a second, when that is asked for or not.
   */
  let brings: Array<number | 'busy' | 'whole' | null> = [];
  const parts: Array<[number, number]> = [
    [0, 4500],
    [4500, 4800],
    [4800, 5000],
  ];
  const [one, two, three] = ['bytes=0-4499', 'bytes=4500-4799', 'bytes=4800-4999'];

  steppedClock();
  beforeEach(() => {
    asked = [];
    given = [];
    vi.stubGlobal('caches', undefined);
    vi.stubGlobal('fetch', async (_: string, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range');
      asked.push(range ?? 'all');
      given.push(init?.signal);
      const n = brings.length ? brings.shift() : 5000;
      if (n === 'whole') return new Promise((r) => setTimeout(() => r(new Response(body)), 1_000));
      if (typeof n !== 'number')
        return n ? new Response(n, { status: 503 }) : new Promise(() => {});
      const [from = 0, to = 4999] = range?.match(/\d+/g)?.map(Number) ?? [];
      const all = body.slice(from, to + 1);
      const sent = new ReadableStream<Uint8Array>({
        start(c) {
          if (n) c.enqueue(all.slice(0, n));
          if (n >= all.length) c.close();
        },
      });
      const headers: Record<string, string> = { 'content-length': String(all.length) };
      if (range) headers['content-range'] = `bytes ${from}-${to}/5000`;
      return new Response(sent, { status: range ? 206 : 200, headers });
    });
  });

  it('asks for the rest, with something here or only the answer', async () => {
    brings = [0, 2000, null];
    expect((await settle(fetchCached(url, 'c'))).bytes).toEqual(body);
    expect(asked).toEqual(['all', 'all', 'bytes=2000-', 'bytes=2000-']);
    // One piece of three: the others are not asked for again.
    asked = [];
    brings = [5000, 5000, 500];
    const order = { size: 5000, parts, first: 1, piece: 1500 };
    const got = await settle(fetchCached(url, 'c', undefined, undefined, order));
    await settle(Promise.all(got.parts ?? []));
    expect(got.bytes).toEqual(body);
    const from = [0, 1500, 3000, 3500, 4500, 4800];
    expect(asked).toEqual(from.map((n) => expect.stringContaining(`=${n}-`)));
    // The first piece is not answered, twice, and another one not at first. Then the host has
    // the file.
    asked = [];
    brings = [null, 'busy', 5000, null];
    const both = { size: 5000, parts, first: 2, piece: 5000 };
    const all = await settle(fetchCached(url, 'c', undefined, undefined, both));
    await settle(Promise.all(all.parts ?? []));
    expect(asked).toEqual([one, two, two, one, one, three]);
  });

  it('takes all of it from a host that gives only some of its parts', async () => {
    brings = ['whole', 5000];
    const order = { size: 5000, parts, first: 2, piece: 5000 };
    const got = await settle(fetchCached(url, 'c', undefined, undefined, order));
    expect(got.bytes).toEqual(body);
    expect(asked).toEqual([one, two, 'all']);
    // What came unasked is not waited for.
    expect(given.map((signal) => signal?.aborted)).toEqual([true, false, false]);
  });

  it('says so when nothing comes any more, or never did', async () => {
    const never = Array.from({ length: 9 }, () => null);
    const message = expect.stringContaining('brought nothing for 30 seconds');
    const error = { message, code: 'model_download' };
    brings = [2000, ...never];
    await expect(settle(fetchCached(url, 'c'))).rejects.toMatchObject(error);
    expect(asked).toHaveLength(8);
    // An answer and nothing more is as good as none.
    asked = [];
    brings = [0, 0];
    await expect(settle(fetchCached(url, 'c'))).rejects.toMatchObject(error);
    expect(asked).toEqual(['all', 'all']);
    // Nor for all of it, when it was in parts that it came.
    asked = [];
    brings = [2000, 5000, ...never];
    const order = { size: 5000, parts, first: 2, piece: 5000 };
    const broken = await settle(fetchCached(url, 'c', undefined, undefined, order));
    await expect(broken.parts?.[0]).rejects.toMatchObject(error);
    expect(asked).toEqual([one, two, ...Array.from({ length: 7 }, () => 'bytes=2000-4499')]);
    // A host that was never heard of is asked twice, for the parts and then for all of it.
    asked = [];
    brings = never;
    const from = performance.now();
    const got = fetchCached(url, 'c', undefined, undefined, order);
    await expect(settle(got)).rejects.toMatchObject(error);
    expect(asked).toEqual([one, two, one, two, 'all', 'all']);
    // Which has less time for an answer the second time.
    expect(performance.now() - from).toBe(2 * (60_000 + 700 + 30_000));
  });
});
