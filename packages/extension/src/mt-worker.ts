/**
 * Translates lines with the engine in vendor/, which build.mjs puts before this. It downloads
 * the models it needs, or finds them on this device.
 */
import { type Model, modelsFor, NoPair } from './mt-files.js';
import { joined, partsOf } from './mt-lines.js';

interface List<T> {
  push_back(x: T): void;
  size(): number;
  get(i: number): { getTranslatedText(): string };
  delete(): void;
}
interface Engine {
  AlignedMemory: new (size: number, align: number) => { getByteArrayView(): Uint8Array };
  AlignedMemoryList: new () => List<unknown>;
  TranslationModel: new (...of: unknown[]) => unknown;
  BlockingService: new (o: {
    cacheSize: number;
  }) => {
    translate(m: unknown, texts: List<string>, o: List<unknown>): List<never>;
    translateViaPivoting(
      a: unknown,
      b: unknown,
      texts: List<string>,
      o: List<unknown>,
    ): List<never>;
  };
  VectorString: new () => List<string>;
  VectorResponseOptions: new () => List<unknown>;
}
declare const loadBergamot: (o: object) => Engine;

export type ToMt = { init: { from: string; to: string } } | { id: number; lines: string[] };
export type FromMt =
  | { loaded: number; total: number }
  | { ready: true }
  | { id: number; out: string[] }
  | { error: string };

const ALIGN: Record<string, number> = { model: 256 };

const config = (name: string) =>
  Object.entries({
    'beam-size': 1,
    normalize: '1.0',
    'word-penalty': 0,
    'max-length-break': 128,
    'mini-batch-words': 1024,
    workspace: 128,
    'max-length-factor': '2.0',
    'skip-cost': true,
    'cpu-threads': 0,
    quiet: true,
    'quiet-translation': true,
    'gemm-precision': /intgemm8\.bin/.test(name) ? 'int8shiftAll' : 'int8shiftAlphaAll',
    alignment: 'soft',
  })
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');

const say = (m: FromMt) => self.postMessage(m);

async function engine(): Promise<Engine> {
  const got = await fetch('bergamot-translator.wasm');
  const wasmBinary = await got.arrayBuffer();
  return new Promise((done, fail) => {
    const e: Engine = loadBergamot({
      INITIAL_MEMORY: 41_943_040,
      wasmBinary,
      print() {},
      printErr() {},
      onAbort: () => fail(new Error('the engine did not start')),
      // It is given back after this.
      onRuntimeInitialized: () => setTimeout(() => done(e)),
    });
  });
}

type Translate = (texts: string[]) => string[];

async function start(from: string, to: string): Promise<Translate> {
  let told = 0;
  const [e, models] = await Promise.all([
    engine(),
    modelsFor(from, to, (loaded, total) => {
      if (loaded < total && performance.now() - told < 100) return;
      told = performance.now();
      say({ loaded, total });
    }),
  ]);
  const service = new e.BlockingService({ cacheSize: 0 });
  const [one, two] = models.map(({ from, to, name, files }: Model) => {
    const put = (kind: string) => {
      const bytes = files[kind];
      if (!bytes) return null;
      const m = new e.AlignedMemory(bytes.byteLength, ALIGN[kind] ?? 64);
      m.getByteArrayView().set(new Uint8Array(bytes));
      return m;
    };
    const words = new e.AlignedMemoryList();
    for (const kind of files.vocab ? ['vocab'] : ['srcVocab', 'trgVocab'])
      words.push_back(put(kind));
    return new e.TranslationModel(
      from,
      to,
      config(name),
      put('model'),
      put('lexicalShortlist'),
      words,
      null,
    );
  });
  return (texts) => {
    if (!texts.length) return [];
    const list = new e.VectorString();
    const options = new e.VectorResponseOptions();
    for (const t of texts) {
      list.push_back(t);
      options.push_back({ qualityScores: false, alignment: false, html: false });
    }
    const got = two
      ? service.translateViaPivoting(one, two, list, options)
      : service.translate(one, list, options);
    const out = texts.map((_, i) => got.get(i).getTranslatedText());
    for (const x of [list, options, got]) x.delete();
    return out;
  };
}

let ready: Promise<Translate> | undefined;

self.onmessage = async ({ data }: MessageEvent<ToMt>) => {
  try {
    if ('init' in data) {
      ready = start(data.init.from, data.init.to);
      await ready;
      return say({ ready: true });
    }
    const translate = await ready;
    if (!translate) return;
    const parts = data.lines.map(partsOf);
    const all = translate(parts.flatMap((p) => p.texts));
    let at = 0;
    const out = parts.map((p) => {
      const mine = all.slice(at, at + p.texts.length);
      at += p.texts.length;
      return joined(p, mine);
    });
    say({ id: data.id, out });
  } catch (err) {
    console.warn('SubtitleDB: translation', err);
    say({ error: err instanceof NoPair ? 'tr.no' : ready ? 'ai.err.model' : 'ai.err' });
  }
};
