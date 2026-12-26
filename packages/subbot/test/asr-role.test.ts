import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AsrRole } from '../src/asr/asr-role.js';
import { layoutOf, MODELS, modelUrl } from '../src/asr/models.js';
import type { FromAsr, ToAsr } from '../src/asr/protocol.js';
import { steppedClock, until } from './clock.js';

/** An engine that keeps what it was told, and writes what it is told to. */
const engine = vi.hoisted(() => ({
  calls: [] as string[],
  says: [] as string[],
  parts: true,
  /** How often the engine rests in a step, and what it is told then. */
  rests: 0,
  told: [] as number[],
}));
vi.mock('../wasm/dist/subbot.js', () => {
  const heard = (name: string, ...args: unknown[]) => {
    engine.calls.push([name, ...args].join(' '));
    return true;
  };
  const mod = {
    load_model: (b: Uint8Array) => heard('model', b.length),
    load_more: (b: Uint8Array) => heard('more', b.length) && engine.parts,
    load_words: (first: number, n: number, b: Uint8Array) => heard('words', first, n, b.length),
    whole: () => true,
    vad: () => '[[1,2]]',
    load_vad: (b: Uint8Array) => b.length === 9,
  };
  type Made = (imports: object, done: (instance: unknown) => void) => void;
  const make = async (o: { rest: () => Promise<number>; instantiateWasm: Made }) => {
    const { rest } = o;
    await new Promise((done) => o.instantiateWasm({}, done));
    let window = { samples: 0, heard: false, audio_ctx: 0 };
    let came = '';
    const rested = async () => {
      let stop = 0;
      for (let i = 0; i < engine.rests && !stop; i++) {
        stop = await rest();
        engine.told.push(stop);
      }
      return !stop;
    };
    return {
      ...mod,
      bring: (pcm: Float32Array, o: string) => {
        window = { ...JSON.parse(o), samples: pcm.length };
      },
      _subbot_hear: async () => {
        heard('hear', window.samples, window.audio_ctx);
        came = String(await rested());
      },
      _subbot_write: async () => {
        heard('write', window.heard);
        await rested();
        came = engine.says.shift() ?? '{"lang":"en","segments":[]}';
      },
      came: () => came,
    };
  };
  return { default: make };
});

/** The smallest engine there is. */
const wasm = () => new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
const web = (own: object) => Object.assign(Object.create(WebAssembly), own);
const url = 'https://m.test/ggml-tiny-q8_0.bin';
const { size, head, words, row, ears } = layoutOf(url) as NonNullable<ReturnType<typeof layoutOf>>;
let posted: FromAsr[] = [];
let role: AsrRole;
/** Lets a part of the file through, by the byte it starts at, in however many pieces. */
let come: (from: number) => Promise<void>;
/** And waits for what the engine is told then, which takes a busy computer longer. */
const brings = async (from: number) => {
  const { length } = engine.calls;
  await come(from);
  await vi.waitFor(() => expect(engine.calls.length).toBeGreaterThan(length));
};
const PARTS = [0, head, words, words + 16384 * row, words + 50256 * row, ears];
const send = (m: ToAsr) => role.handle(m);
const told = (type: FromAsr['type']) => posted.filter((m) => m.type === type);
const opts = { language: 'auto', audioCtx: 296 } as Extract<ToAsr, { type: 'transcribe' }>['opts'];

beforeEach(() => {
  posted = [];
  Object.assign(engine, { calls: [], says: [], parts: true, rests: 0, told: [] });
  const open = new Map<number, () => void>();
  const gates = PARTS.map((at) => new Promise<void>((resolve) => open.set(at, resolve)));
  vi.stubGlobal('caches', undefined);
  vi.stubGlobal('WebAssembly', web({ promising: (f: () => void) => async () => f() }));
  vi.stubGlobal('fetch', async (at: string, init?: RequestInit) => {
    if (at.endsWith('/subbot-vad.bin')) return new Response(new Uint8Array(9));
    if (at.endsWith('.wasm')) return wasm();
    const [from = 0, to = 0] =
      new Headers(init?.headers).get('range')?.match(/\d+/g)?.map(Number) ?? [];
    await gates[PARTS.filter((at) => at <= from).length - 1];
    return new Response(new Uint8Array(to + 1 - from), { status: 206 });
  });
  come = async (from) => {
    open.get(from)?.();
    await new Promise((r) => setTimeout(r, 20));
  };
  role = new AsrRole((m) => posted.push(m));
  send({
    type: 'init',
    modelUrl: url,
    wasmUrl: 'https://m.test/subbot.wasm',
    cacheName: 'c',
    load: true,
  });
});
afterEach(() => vi.unstubAllGlobals());

it('listens, writes English and then everything as the parts of the model come in', async () => {
  const pcm = new Int16Array(64000);
  send({ type: 'hear', pcm, t0: 3, audioCtx: 296 });
  await brings(0);
  expect(engine.calls).toEqual([`model ${head}`]);
  await brings(ears);
  expect(engine.calls.slice(1)).toEqual([`more ${size - ears}`, 'hear 64000 296']);
  await brings(words + 50256 * row);
  expect(told('early')).toHaveLength(0);
  await brings(words);
  expect(told('early')).toHaveLength(1);
  expect(told('ready')).toHaveLength(0);

  // The window it has listened to, before the last words are in.
  await send({ type: 'transcribe', id: 1, pcm, t0: 3, opts });
  expect(engine.calls.at(-1)).toBe('write true');
  expect(told('done')).toMatchObject([{ id: 1, early: true }]);

  // Not one it can write yet: that waits, and is not listened to again.
  const wait = '{"lang":"de","wait":true}';
  engine.says = [wait, wait, wait, wait, '{"lang":"de","segments":[]}'];
  // Given up while it waits, it is let go of there and then.
  const left = send({ type: 'transcribe', id: 9, pcm, t0: 9, opts });
  await new Promise((r) => setTimeout(r, 20));
  send({ type: 'cancel', id: 9 });
  await left;
  expect(posted.at(-1)).toMatchObject({ type: 'error', id: 9, code: 'aborted' });
  const from = performance.now();
  const german = send({ type: 'transcribe', id: 2, pcm, t0: 9, opts });
  await new Promise((r) => setTimeout(r, 20));
  send({ type: 'cancel', id: 8 });
  await new Promise((r) => setTimeout(r, 20));
  expect(told('done')).toHaveLength(1);
  await come(words + 16384 * row);
  await german;
  // Of which the download is no part.
  const { ms } = told('done')[1] as Extract<FromAsr, { type: 'done' }>;
  expect(ms).toBeLessThan(performance.now() - from - 35);
  expect(told('ready')).toHaveLength(1);
  expect(engine.calls.slice(-2)).toEqual([
    `words 16384 ${50256 - 16384} ${(50256 - 16384) * row}`,
    'write true',
  ]);
  expect(told('done')[1]).toEqual(expect.not.objectContaining({ early: true }));
  expect(told('error')).toHaveLength(1);
});

it('goes on loading while it listens, and writes the first line before it loads the rest', async () => {
  const pcm = new Int16Array(64000);
  engine.rests = 1e6;
  send({ type: 'hear', pcm, t0: 3, audioCtx: 296 });
  for (const at of [0, ears, words + 50256 * row, words]) await brings(at);
  expect(engine.calls.slice(2).map((c) => c.split(' ').slice(0, 2).join(' '))).toEqual([
    'hear 64000',
    'words 50256',
    `more ${ears - words - 51865 * row}`,
    'words 0',
  ]);
  expect(told('early')).toHaveLength(0);
  // Another window, before it is done with that one.
  send({ type: 'hear', pcm: pcm.slice(9), t0: 7, audioCtx: 296 });
  await vi.waitFor(() => expect(engine.calls.at(-1)).toBe('hear 63991 296'));
  expect(engine.told.filter(Boolean)).toHaveLength(1);
  engine.rests = 0;
  await new Promise((r) => setTimeout(r, 20));
  expect(told('early')).toHaveLength(1);

  engine.rests = 1e6;
  const first = send({ type: 'transcribe', id: 1, pcm: pcm.slice(9), t0: 7, opts });
  await come(words + 16384 * row);
  await come(head);
  expect(engine.calls.at(-1)).toBe('write true');
  engine.rests = 0;
  await first;
  await vi.waitFor(() => expect(told('stored')).toHaveLength(1));
  expect(posted.map((m) => m.type).filter((t) => t !== 'progress')).toEqual([
    'listening',
    'early',
    'done',
    'ready',
    'stored',
  ]);
});

it('sees to its messages in the middle of a window, and gives up one nobody waits for', async () => {
  for (const at of [0, ears, words + 50256 * row, words, words + 16384 * row, head]) await come(at);
  await vi.waitFor(() => expect(told('ready')).toHaveLength(1));
  const pcm = new Int16Array(64000);
  engine.rests = 1e6;
  const first = send({ type: 'transcribe', id: 1, pcm, t0: 0, opts });
  // What is posted is seen to between two rests.
  await new Promise((r) => setTimeout(r, 5));
  await send({ type: 'cancel', id: 7 });
  await new Promise((r) => setTimeout(r, 5));
  expect(told('done')).toHaveLength(0);
  await send({ type: 'cancel', id: 1 });
  await first;
  expect(posted.at(-1)).toMatchObject({ type: 'error', id: 1, code: 'aborted' });
  expect(engine.told.filter(Boolean)).toHaveLength(1);
  // The one after it is written as any other.
  Object.assign(engine, { rests: 3, told: [] });
  await send({ type: 'transcribe', id: 2, pcm, t0: 9, opts });
  expect(posted.at(-1)).toMatchObject({ type: 'done', id: 2 });
  expect(engine.told).toEqual([0, 0, 0]);
});

it('takes the English model in one, from the page or its makers, and keeps it', async () => {
  const name = MODELS.balanced.english as string;
  expect(modelUrl(name)).toMatch(/^https:\/\/huggingface\.co\/.+\/resolve\/\w{40}\/[^/]+\.gguf$/);
  const own = modelUrl(name, 'https://m.test/models');
  expect(own).toBe(`https://m.test/models/${name}`);
  const kept: string[] = [];
  const cache = { match: async () => undefined, put: async (at: string) => kept.push(at) };
  vi.stubGlobal('caches', { open: async () => cache });
  vi.stubGlobal('fetch', async (at: string) => {
    if (at === own) return new Response('GGUF, and more');
    return at.endsWith('.wasm') ? wasm() : new Response(new Uint8Array(9));
  });
  const wasmUrl = 'https://m.test/subbot.wasm';
  const said: FromAsr[] = [];
  role = new AsrRole((m) => said.push(m));
  send({ type: 'init', modelUrl: own, wasmUrl, cacheName: 'c', load: true });
  await vi.waitFor(() => expect(said.at(-1)).toEqual({ type: 'stored', kept: true }));
  expect(engine.calls).toEqual(['model 14']);
  expect(kept).toEqual([own]);
});

it('loads a file whose parts are not what they should be like any other', async () => {
  engine.parts = false;
  for (const at of [0, ears, words + 50256 * row, words, words + 16384 * row, head]) await come(at);
  await vi.waitFor(() => expect(told('ready')).toHaveLength(1));
  expect(engine.calls.at(-1)).toBe(`model ${size}`);
  expect(told('early')).toHaveLength(0);
});

describe('on a connection that goes silent', () => {
  steppedClock();

  it('asks again for the engine and the voice detector, each on its own', async () => {
    const code = new WebAssembly.Module(await wasm().arrayBuffer());
    const d = (a: number, b: number) => 4 * a * b;
    // At once: the stepped clock would run past the real ones.
    const instantiate = async () => ({ instance: { exports: { d } } });
    const compileStreaming = (res: Response) => res.arrayBuffer().then(() => code);
    vi.stubGlobal('WebAssembly', web({ instantiate, compileStreaming }));
    const from = performance.now();
    const asked: Array<[string, number, RequestCache?]> = [];
    const [vad, relaxed, plain] = ['subbot-vad.bin', 'subbot-relaxed.wasm', 'subbot.wasm'];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const [, name = ''] = url.split('https://n.test/');
      const before = asked.filter(([n]) => n === name).length;
      asked.push([name, (performance.now() - from) / 1000, init?.cache]);
      if (name === relaxed && !before) return new Response(new ReadableStream());
      if (name === relaxed || (name === vad && !before)) return new Promise(() => {});
      return name === vad ? new Response(new Uint8Array(9)) : wasm();
    });
    const said: FromAsr[] = [];
    const wasmUrl = `https://n.test/${plain}`;
    void new AsrRole((m) => said.push(m)).handle({ type: 'init', wasmUrl, cacheName: 'c' });
    await until(() => said.some((m) => m.type === 'listening'));
    // The build that every host has comes last.
    expect(asked.filter(([name]) => name)).toEqual([
      [vad, 0, undefined],
      [relaxed, 0, undefined],
      [relaxed, 60, 'reload'],
      [vad, 60.7, 'reload'],
      [plain, 90, undefined],
    ]);
  });
});
