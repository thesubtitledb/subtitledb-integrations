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
  it('hands the bytes over before they are stored, and says when they are', async () => {
    const store = stubCaches();
    const asked = answer({ 'content-length': '5000' });
    const seen: Array<[number, number]> = [];
    const got = await fetchCached('https://m.test/a.bin', 'c', (l, t) => seen.push([l, t]));
    expect(got.bytes).toEqual(body);
    expect(seen.at(-1)).toEqual([5000, 5000]);
    let stored = false;
    got.stored.then((kept) => {
      stored = kept;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(stored).toBe(false);
    expect(await isCached('https://m.test/a.bin', 'c')).toBe(false);
    store.finish();
    await got.stored;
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
      expect(await got.stored).toBe(false);
    }
  });

  it('does not keep what is not all there, or not the file it should be', async () => {
    const store = stubCaches();
    vi.stubGlobal('setTimeout', (up: () => void) => queueMicrotask(up));
    answer({ 'content-length': '9000' });
    const short = await fetchCached('https://m.test/a.bin', 'c');
    expect(await short.stored).toBe(false);
    answer({ 'content-length': '5000' });
    const page = await fetchCached('https://m.test/a.bin', 'c', undefined, (b) => b[0] === 0x6c);
    expect(await page.stored).toBe(false);
    store.finish();
    expect(await isCached('https://m.test/a.bin', 'c')).toBe(false);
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
