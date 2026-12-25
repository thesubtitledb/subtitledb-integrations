/**
 * The ASR role of the worker: one engine with one model, fed windows, answering
 * segments.
 *
 * Single-threaded by construction (no SharedArrayBuffer on a page we do not
 * control), so the parallelism is in how many of these the main thread spawns, not
 * inside one. A window rests every 10 ms where the browser can suspend WebAssembly: the
 * model goes on coming in then, the next window is listened to, or this one given up.
 * Elsewhere it blocks this worker until it is done; the main thread never blocks.
 */
import createSubbot, { type SubbotModule } from '../../wasm/dist/subbot.js';
import { toFloat32 } from '../audio/resample.js';
import type { Segment } from '../cues.js';
import { SubbotError } from '../errors.js';
import { engineUrl } from './engine.js';
import { type Fetched, fetchCached, type Order } from './fetch-cached.js';
import { type Layout, layoutOf } from './models.js';
import type { AsrOptions, FromAsr, ToAsr } from './protocol.js';

type Post = (m: FromAsr, transfer?: Transferable[]) => void;

/** As Whisper's files start, and the English model's. */
const isModel = (b: Uint8Array): boolean =>
  /^(lmgg|GGUF)$/.test(String.fromCharCode(...b.subarray(0, 4)));

/**
 * The table of words goes from the commonest to the rarest, and ends with what is not one:
 * the languages, the times and the like. Of what is said in English films one word in forty
 * is not among the first 16384. In other languages it is up to one in three.
 */
const WORDS = 51_865;
const COMMON = 16_384;
const LAST = 50_256;

/**
 * What listens first, then what writes, the commonest words and the others. Between the head
 * and the words are the places in a window, which the engine calculates: for the cache alone.
 */
function orderOf({ size, head, words, row, ears }: Layout): Order {
  const common = words + COMMON * row;
  const last = words + LAST * row;
  return {
    size,
    parts: [
      [0, head],
      [ears, size],
      [last, ears],
      [words, common],
      [common, last],
      [head, words],
    ],
    first: 4,
    piece: 3_000_000,
  };
}

type Init = Extract<ToAsr, { type: 'init' }>;
type Hear = Extract<ToAsr, { type: 'hear' }>;
type Written = {
  error?: string;
  wait?: boolean;
  lang?: string;
  likely?: [string, number];
  segments?: Segment[];
  cut?: number;
  early?: boolean;
};
/** JavaScript Promise Integration: Chrome 137, Firefox 153, Safari 27. */
type Suspendable = { promising?: (f: () => void) => () => Promise<void> };
/** ES2024: Chrome 114, Firefox 122, Safari 17.4. */
type Freeable = { transfer?: (size: number) => void };
type Scheduling = { scheduler?: { postTask?: (f: () => void) => Promise<void> } };
type Progress = (what: 'wasm' | 'model') => (loaded: number, total: number) => void;

export class AsrRole {
  private mod: SubbotModule | null = null;
  private assets: Init | null = null;
  private engine: Promise<void> | null = null;
  private loading = false;
  /** How much of the model is in: what listens, English too, or all of it. */
  private has: 'nothing' | 'ears' | 'english' | 'all' = 'nothing';
  private whole = () => {};
  private readonly all = new Promise<void>((resolve) => {
    this.whole = resolve;
  });
  /** A window to listen to once that can be done, and the one that was listened to last. */
  private next: Hear | null = null;
  private heard: Hear | null = null;
  /** What the engine is at, one thing at a time, and whether that is still wanted. */
  private run: Promise<unknown> = Promise.resolve();
  private wanted = () => true;
  /** The last window that nobody waits for, and what hears of it while the model comes in. */
  private unwanted: number | null = null;
  private cancelled = () => {};
  private readonly tick = new MessageChannel();

  constructor(private readonly post: Post) {}

  async handle(m: ToAsr): Promise<void> {
    try {
      if (m.type === 'init') await this.init(m);
      else if (m.type === 'load') await this.load();
      else if (m.type === 'hear') await this.hear(m);
      else if (m.type === 'transcribe') await this.transcribe(m.id, m.pcm, m.t0, m.opts);
      else if (m.type === 'cancel') {
        this.unwanted = m.id;
        this.cancelled();
      } else if (m.type === 'vad') this.vad(m.id, m.pcm, m.t0);
    } catch (err) {
      const id = 'id' in m ? m.id : undefined;
      const code = err instanceof SubbotError ? err.code : undefined;
      const message = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', id, message, code });
    }
  }

  /** What was posted in the meantime is seen to before this is answered: 1 to stop. */
  private readonly rest = async (): Promise<number> => {
    const { scheduler } = globalThis as Scheduling;
    const { port1, port2 } = this.tick;
    // A message to itself wakes a worker later than a task does, on a busy computer.
    if (scheduler?.postTask) await scheduler.postTask(() => {});
    else
      await new Promise((resolve) => {
        port1.onmessage = resolve;
        port2.postMessage(0);
      });
    return this.wanted() ? 0 : 1;
  };

  /** Once the engine is done with what it is at. */
  private after<T>(job: () => Promise<T> | T): Promise<T> {
    const mine = this.run.then(job);
    this.run = mine.catch(() => {});
    return mine;
  }

  /** Ten times a second: each one is drawn, by the page the first line is waited for on. */
  private readonly progress: Progress = (what) => {
    let told = -100;
    return (loaded, total) => {
      const now = performance.now();
      if (loaded < total && now - told < 100) return;
      told = now;
      this.post({ type: 'progress', what, loaded, total });
    };
  };

  /**
   * Two phases, so a worker can be started before anyone has asked for a model: the
   * engine comes up on `init`, the model on `load`, or on `init` itself with `load`
   * set, in which case the fetch overlaps the compile.
   */
  private async init(m: Init): Promise<void> {
    this.assets = m;
    const fetching = m.load && m.modelUrl ? this.fetchModel(m.modelUrl, m) : null;
    this.engine = this.compile(m);
    await this.engine;
    if (fetching) {
      this.loading = true;
      await this.finishLoad(fetching);
    }
  }

  private async load(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    const m = this.assets;
    if (!m?.modelUrl || !this.engine) throw new Error('ASR worker loaded before init');
    const fetching = this.fetchModel(m.modelUrl, m);
    await this.engine;
    await this.finishLoad(fetching);
  }

  private fetchModel(url: string, { cacheName }: Init): Promise<Fetched> {
    const layout = layoutOf(url);
    const order = layout ? orderOf(layout) : undefined;
    const model = fetchCached(url, cacheName, this.progress('model'), isModel, order);
    // One that fails while the engine is waited for is heard of when its turn comes.
    model.catch(() => {});
    return model;
  }

  /** The engine, and next to it the voice detector, which needs no model to tell who speaks. */
  private async compile({ wasmUrl }: Init): Promise<void> {
    const vad = fetch(wasmUrl.replace(/subbot\.wasm$/, 'subbot-vad.bin')).then((res) => {
      if (!res.ok) throw new Error(`${res.url} answered ${res.status}`);
      return res.arrayBuffer();
    });
    vad.catch(() => {});
    // The engine is not fetched by hand: given its URL the glue streams it through
    // WebAssembly.instantiateStreaming, which compiles as the bytes arrive and, in
    // Chromium, keeps the optimised code in the code cache against the URL. The next
    // run then starts on fast code rather than on the baseline tier for its first
    // seconds, which is most of the first window. The HTTP cache holds the file.
    const engine = this.progress('wasm');
    engine(0, 1);
    const load = (url: string) =>
      createSubbot({
        // Never let the glue look for the .wasm next to a blob: URL.
        locateFile: () => url,
        print: () => {},
        printErr: () => {},
        rest: this.rest,
      });
    const url = await engineUrl(wasmUrl);
    const mod = await load(url).catch((e) => {
      if (url === wasmUrl) throw e;
      return load(wasmUrl);
    });
    if (!mod.load_vad(new Uint8Array(await vad)))
      throw new Error('the voice detector could not be read');
    engine(1, 1);
    this.mod = mod;
    this.post({ type: 'listening' });
  }

  private async finishLoad(fetching: Promise<Fetched>): Promise<void> {
    const mod = this.mod;
    if (!mod) throw new Error('ASR engine missing');
    const model = await fetching;
    const row = layoutOf(this.assets?.modelUrl ?? '')?.row ?? 0;
    if (!(model.parts && (await this.inParts(mod, model.parts, row)))) {
      // A file that is not what its size said goes in as any other.
      await Promise.all(model.parts ?? []);
      const load = () => mod.load_model(model.bytes, true) && mod.whole();
      if (!(await this.after(load))) throw new Error('the engine could not load the model');
    }
    this.has = 'all';
    this.whole();
    this.post({ type: 'ready' });
    // It holds a worker up. The window that is asked for now comes first.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await this.run;
    this.post({ type: 'stored', kept: await model.store() });
    // The engine has a copy of its own. Left to be collected, this one stays for a while.
    (model.bytes.buffer as Freeable).transfer?.(0);
  }

  /** The model as it comes in, in the order of `orderOf`. False when it is not such a file. */
  private async inParts(
    mod: SubbotModule,
    parts: Array<Promise<Uint8Array>>,
    row: number,
  ): Promise<boolean> {
    const [head, ears, writer, common, others] = parts as [
      Promise<Uint8Array>,
      Promise<Uint8Array>,
      Promise<Uint8Array>,
      Promise<Uint8Array>,
      Promise<Uint8Array>,
    ];
    if (!mod.load_model(await head, true) || !mod.load_more(await ears)) return false;
    this.has = 'ears';
    if (this.next) this.hear(this.next).catch(() => {});
    // The last words are in front of it.
    const rest = await writer;
    const words = (WORDS - LAST) * row;
    if (!mod.load_words(LAST, WORDS - LAST, rest.subarray(0, words))) return false;
    if (!mod.load_more(rest.subarray(words))) return false;
    if (!mod.load_words(0, COMMON, await common)) return false;
    await this.run;
    this.has = 'english';
    this.post({ type: 'early' });
    const last = await others;
    // Not in the middle of a window: the first line comes first.
    return this.after(() => mod.load_words(COMMON, LAST - COMMON, last) && mod.whole());
  }

  /** One of the engine's long steps on a window, which rests where it can. */
  private async step(
    name: '_subbot_hear' | '_subbot_write',
    pcm: Int16Array,
    opts: object,
    wanted: () => boolean,
  ): Promise<unknown> {
    const mod = this.mod as SubbotModule;
    const { promising } = WebAssembly as Suspendable;
    this.wanted = wanted;
    mod.bring(toFloat32(pcm, true), JSON.stringify(opts), Boolean(promising));
    await (promising ? promising(mod[name])() : mod[name]());
    return JSON.parse(mod.came());
  }

  /** The larger part of the work on a window, which needs the half that listens alone. */
  private async hear(m: Hear): Promise<void> {
    this.next = m;
    if (this.has === 'nothing') return;
    await this.after(async () => {
      if (this.next !== m) return;
      this.next = null;
      const heard = this.step('_subbot_hear', m.pcm, { audio_ctx: m.audioCtx }, () => !this.next);
      this.heard = (await heard) ? m : null;
    });
  }

  private async write(id: number, pcm: Int16Array, t0: number, opts: AsrOptions): Promise<Written> {
    const h = this.heard;
    this.heard = null;
    const early = this.has !== 'all';
    const o = {
      language: opts.language,
      translate: opts.translate,
      audio_ctx: opts.audioCtx,
      token_timestamps: opts.tokenTimestamps,
      max_len: opts.maxLen,
      single_segment: opts.singleSegment,
      max_chars: opts.maxChars,
      no_context: true,
      time_offset: t0,
      heard: h?.t0 === t0 && h.pcm.length === pcm.length && h.audioCtx === opts.audioCtx,
      ...(opts.prompt ? { prompt: opts.prompt } : {}),
    };
    const r = (await this.step('_subbot_write', pcm, o, () => this.unwanted !== id)) as Written;
    if (this.unwanted === id) throw new SubbotError('nobody waits for it', 'aborted');
    if (r.error) throw new Error(r.error);
    // Another language takes all of the words, and no more listening.
    if (r.wait) this.heard = { type: 'hear', pcm, t0, audioCtx: opts.audioCtx };
    return { ...r, early };
  }

  private async transcribe(
    id: number,
    pcm: Int16Array,
    t0: number,
    opts: AsrOptions,
  ): Promise<void> {
    if (this.has === 'nothing' || this.has === 'ears')
      throw new Error('ASR worker used before its model loaded');
    let started = performance.now();
    const write = () => this.after(() => this.write(id, pcm, t0, opts));
    let r = await write();
    while (r.wait) {
      const cancelled = new Promise<void>((resolve) => {
        this.cancelled = resolve;
      });
      await Promise.race([this.all, cancelled]);
      // The download is no part of how fast this device is.
      started = performance.now();
      r = await write();
    }
    this.post({
      type: 'done',
      id,
      segments: r.segments ?? [],
      lang: r.lang ?? opts.language,
      ...(r.likely ? { likely: r.likely } : {}),
      ms: performance.now() - started,
      ...(r.cut === undefined ? {} : { cut: r.cut }),
      ...(r.early ? { early: true } : {}),
    });
  }

  private vad(id: number, pcm: Int16Array, t0: number): void {
    const mod = this.mod;
    if (!mod) throw new Error('ASR worker used before it could listen');
    const r = JSON.parse(mod.vad(toFloat32(pcm))) as Array<[number, number]> | { error: string };
    if (!Array.isArray(r)) throw new Error(r.error);
    this.post({ type: 'spans', id, spans: r.map(([a, b]) => [a + t0, b + t0]) });
  }
}
