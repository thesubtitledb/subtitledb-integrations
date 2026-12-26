import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { pass, steppedClock } from './clock.js';

let limitedFetch: typeof import('../src/silence.js').limitedFetch;

/** The requests that were made, each answered and brought its bytes when a test says so. */
let asked: Array<{
  signal: AbortSignal;
  /** By the host that was asked, or by the one it sent the request on to. */
  answer: (redirected?: boolean) => void;
  bring: () => void;
  end: () => void;
}>;
const given = () => asked.map((a) => a.signal.aborted);
/** What is told to who asked for `name`: that all of it came, or what went wrong. */
const get = (name: string) =>
  limitedFetch(`https://m.test/${name}?key=1`)
    .then((res) => res.arrayBuffer())
    .then(
      () => 'all of it',
      (e: Error) => e.message,
    );

steppedClock();
beforeEach(async () => {
  // It learns how slow the answers are.
  vi.resetModules();
  ({ limitedFetch } = await import('../src/silence.js'));
  asked = [];
  vi.stubGlobal('fetch', (_: string, init: RequestInit) => {
    let body: ReadableStreamDefaultController<Uint8Array>;
    const sent = new ReadableStream<Uint8Array>({
      start(c) {
        body = c;
      },
    });
    return new Promise<Response>((resolve) => {
      asked.push({
        signal: init.signal as AbortSignal,
        answer: (redirected = false) =>
          resolve(Object.defineProperty(new Response(sent), 'redirected', { value: redirected })),
        bring: () => body.enqueue(new Uint8Array(1)),
        end: () => body.close(),
      });
    });
  });
});
afterEach(() => vi.unstubAllGlobals());

it('gives up a request without an answer, without a first byte and without another', async () => {
  const [a, b, c] = ['a', 'b', 'c'].map(get);
  asked[1]?.answer();
  asked[2]?.answer();
  // However slow it is, it brings something.
  for (let i = 0; i < 20; i++) {
    await pass(29_000);
    asked[2]?.bring();
  }
  expect(await a).toBe('https://m.test/a brought nothing for 60 seconds');
  expect(await b).toBe('https://m.test/b brought nothing for 60 seconds');
  // A computer that slept: its clock is far on, and its timers are not.
  await pass(0);
  vi.setSystemTime(Date.now() + 3_600_000);
  await pass(29_000);
  expect(given()).toEqual([true, true, false]);
  await pass(1_000);
  expect(await c).toBe('https://m.test/c brought nothing for 30 seconds');
  expect(given()).toEqual([true, true, true]);
});

it('lets a request wait for its turn behind those from before it, and behind no other', async () => {
  const all = ['a', 'b', 'c'].map(get);
  asked[1]?.answer();
  for (let i = 0; i < 10; i++) {
    asked[1]?.bring();
    await pass(20_000);
  }
  expect(given()).toEqual([true, false, false]);
  asked[1]?.end();
  await pass(59_000);
  expect(given()).toEqual([true, false, false]);
  asked[2]?.answer();
  asked[2]?.end();
  expect(await Promise.all(all)).toEqual([
    expect.stringContaining('nothing for 60'),
    'all of it',
    'all of it',
  ]);
});

it('goes by who came first at a host that they were sent on to', async () => {
  const all = ['a', 'b', 'c'].map(get);
  asked[1]?.answer(true);
  await pass(1_000);
  asked[0]?.answer(true);
  for (let i = 0; i < 10; i++) {
    asked[1]?.bring();
    await pass(20_000);
  }
  // Nor is one given up that was not sent on yet: it was asked for after them.
  expect(given()).toEqual([false, false, false]);
  asked[2]?.answer();
  for (const one of asked) one.end();
  expect(await Promise.all(all)).toEqual(['all of it', 'all of it', 'all of it']);
});

it('has more patience where answers are slow to come, up to two minutes', async () => {
  const slow = async (answer: number, byte: number) => {
    void get('a');
    await pass(answer);
    asked.at(-1)?.answer();
    await pass(byte);
    asked.at(-1)?.bring();
    // A pause after that tells nothing of it.
    await pass(29_000);
    asked.at(-1)?.bring();
    await pass(0);
  };
  await slow(25_000, 0);
  await slow(0, 0);
  const b = get('b');
  await pass(74_000);
  expect(given().at(-1)).toBe(false);
  await pass(1_000);
  expect(await b).toContain('nothing for 75 seconds');
  await slow(0, 50_000);
  const again = expect(limitedFetch('https://m.test/c', {}, true)).rejects.toThrow('for 120');
  await pass(119_000);
  expect(given().at(-1)).toBe(false);
  await pass(1_000);
  await again;
});

it("keeps out of the browser's own cache when it asks again", async () => {
  const caches: unknown[] = [];
  const ask = async (_: unknown, init?: RequestInit) => {
    caches.push(init?.cache);
    return new Response('a');
  };
  for (const again of [false, true]) await limitedFetch('https://m.test/a', {}, again, ask);
  await limitedFetch('https://m.test/a', { cache: 'no-store' }, true, ask);
  expect(caches).toEqual([undefined, 'reload', 'no-store']);
});

it('ends a request whose answer nobody wants', async () => {
  const got = limitedFetch('https://m.test/a');
  asked[0]?.answer();
  await (await got).body?.cancel();
  expect(given()).toEqual([true]);
});

it("leaves a file of the page's own as it is", async () => {
  const file = new Response('a film');
  vi.stubGlobal('fetch', async () => file);
  expect(await limitedFetch('blob:https://m.test/1')).toBe(file);
});
