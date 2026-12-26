import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pass, steppedClock } from './clock.js';

let engineAt: typeof import('../src/asr/engine.js').engineAt;

/** The smallest there is. */
const file = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
const url = 'https://m.test/subbot.wasm';

beforeEach(async () => {
  // It learns how slow the answers are.
  vi.resetModules();
  ({ engineAt } = await import('../src/asr/engine.js'));
});
afterEach(() => vi.unstubAllGlobals());

it('takes the engine of a host that does not say what it is, and says what is none', async () => {
  let answer = new Response(file);
  vi.stubGlobal('fetch', async () => answer);
  expect(await engineAt(url)).toBeInstanceOf(WebAssembly.Module);
  answer = new Response('not found', { status: 404 });
  await expect(engineAt(url)).rejects.toThrow('subbot.wasm answered 404');
});

describe('on a slow or silent line', () => {
  steppedClock();

  it('goes by what comes of the engine itself, and compiles the answer as it is', async () => {
    let bring: (bytes: Uint8Array) => void = () => {};
    let end = () => {};
    const sent = new ReadableStream<Uint8Array>({
      start(c) {
        bring = (bytes) => c.enqueue(bytes);
        end = () => c.close();
      },
    });
    const answer = new Response(sent);
    let given: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', async (_: string, init?: RequestInit) => {
      given = init?.signal;
      return answer;
    });
    const compiled: unknown[] = [];
    const compileStreaming = (res: Response) => {
      compiled.push(res);
      return res.arrayBuffer().then((bytes) => new WebAssembly.Module(bytes));
    };
    vi.stubGlobal('WebAssembly', Object.assign(Object.create(WebAssembly), { compileStreaming }));
    const slow = engineAt(url);
    for (const byte of file) {
      await pass(29_000);
      bring(Uint8Array.of(byte));
    }
    await pass(29_000);
    expect(given?.aborted).toBe(false);
    end();
    expect(await slow).toBeInstanceOf(WebAssembly.Module);
    // Chromium keeps the code with that one, and with no other.
    expect(compiled).toEqual([answer]);
    expect(compiled[0]).toBe(answer);
  });

  it('gives it up when nothing comes', async () => {
    let given: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', async (_: string, init?: RequestInit) => {
      given = init?.signal;
      return new Response(new ReadableStream());
    });
    const compileStreaming = () => new Promise(() => {});
    vi.stubGlobal('WebAssembly', Object.assign(Object.create(WebAssembly), { compileStreaming }));
    const silent = expect(engineAt(url)).rejects.toThrow('brought nothing for 60 seconds');
    await pass(60_000);
    await silent;
    expect(given?.aborted).toBe(true);
  });
});
