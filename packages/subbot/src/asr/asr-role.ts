/**
 * The ASR role of the worker: one whisper.cpp instance, fed windows, answering
 * segments as they are decoded.
 *
 * Single-threaded by construction (no SharedArrayBuffer on a page we do not
 * control), so the parallelism is in how many of these the main thread spawns, not
 * inside one. A call blocks this worker until the window is done; the main thread
 * never blocks.
 */
import createSubbot, { type SubbotModule } from '../../wasm/dist/subbot.js';
import { toFloat32 } from '../audio/resample.js';
import type { Segment } from '../cues.js';
import { type Fetched, fetchCached } from './fetch-cached.js';
import type { AsrOptions, FromAsr, ToAsr } from './protocol.js';

type Post = (m: FromAsr, transfer?: Transferable[]) => void;

/** "lmgg", as every ggml file starts. */
const isModel = (b: Uint8Array): boolean =>
  b[0] === 0x6c && b[1] === 0x6d && b[2] === 0x67 && b[3] === 0x67;

type Init = Extract<ToAsr, { type: 'init' }>;
type Models = { model: Promise<Fetched | null>; vad: Promise<Fetched | null> };
type Progress = (what: 'wasm' | 'model' | 'vad') => (loaded: number, total: number) => void;

export class AsrRole {
  private mod: SubbotModule | null = null;
  /** Whether there is a voice detector. Null while that is not known. */
  private hears: boolean | null = null;
  private assets: Init | null = null;
  private engine: Promise<void> | null = null;
  private loading = false;
  private loaded = false;

  constructor(private readonly post: Post) {}

  async handle(m: ToAsr): Promise<void> {
    try {
      if (m.type === 'init') await this.init(m);
      else if (m.type === 'load') await this.load();
      else if (m.type === 'transcribe') this.transcribe(m.id, m.pcm, m.t0, m.opts);
      else if (m.type === 'vad') this.vad(m.id, m.pcm, m.t0);
      else if (m.type === 'detect') this.detect(m.id, m.pcm);
    } catch (err) {
      const id = 'id' in m ? m.id : undefined;
      this.post({ type: 'error', id, message: err instanceof Error ? err.message : String(err) });
    }
  }

  private readonly progress: Progress = (what) => (loaded, total) =>
    this.post({ type: 'progress', what, loaded, total });

  /**
   * Two phases, so a worker can be started before anyone has asked for a model: the
   * engine comes up on `init`, the model on `load`, or on `init` itself with `load`
   * set, in which case the fetch overlaps the compile.
   */
  private async init(m: Init): Promise<void> {
    this.assets = m;
    const fetching = m.load ? this.fetchModels(m) : null;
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
    if (!m || !this.engine) throw new Error('ASR worker loaded before init');
    const fetching = this.fetchModels(m);
    await this.engine;
    await this.finishLoad(fetching);
  }

  private fetchModels(m: Init): Models {
    const get = (url: string, what: 'model' | 'vad') =>
      fetchCached(url, m.cacheName, this.progress(what), isModel);
    const models = {
      model: m.modelUrl ? get(m.modelUrl, 'model') : Promise.resolve(null),
      vad: m.vadUrl ? get(m.vadUrl, 'vad') : Promise.resolve(null),
    };
    // One that fails while the other is waited for is heard of when its turn comes.
    for (const p of Object.values(models)) p.catch(() => {});
    return models;
  }

  private async compile(m: Init): Promise<void> {
    // The engine is not fetched by hand: given its URL the glue streams it through
    // WebAssembly.instantiateStreaming, which compiles as the bytes arrive and, in
    // Chromium, keeps the optimised code in the code cache against the URL. The next
    // run then starts on fast code rather than on the baseline tier for its first
    // seconds, which is most of the first window. The HTTP cache holds the file.
    const engine = this.progress('wasm');
    engine(0, 1);
    const mod = await createSubbot({
      // Never let the glue look for the .wasm next to a blob: URL.
      locateFile: () => m.wasmUrl,
      print: () => {},
      printErr: () => {},
    });
    engine(1, 1);
    this.mod = mod;
  }

  /** The voice detector first: it is a fiftieth of the model's size, and has work to do by then. */
  private async finishLoad(fetching: Models): Promise<void> {
    const mod = this.mod;
    if (!mod) throw new Error('ASR engine missing');
    const vad = await fetching.vad;
    if (vad && !mod.load_vad(vad.bytes)) throw new Error('whisper could not load the VAD model');
    this.hears = Boolean(vad);
    this.post({ type: 'listening' });
    const model = await fetching.model;
    if (!model) return;
    if (!mod.load_model(model.bytes, true)) throw new Error('whisper could not load the model');
    this.loaded = true;
    this.post({ type: 'ready' });
    const kept = await Promise.all([model.stored, vad?.stored ?? true]);
    this.post({ type: 'stored', kept: kept.every(Boolean) });
  }

  private need(): SubbotModule {
    if (!this.mod || !this.loaded) throw new Error('ASR worker used before its model loaded');
    return this.mod;
  }

  private transcribe(id: number, pcm: Int16Array, t0: number, opts: AsrOptions): void {
    const mod = this.need();
    const started = performance.now();
    mod.onSegment = (json) => {
      const s = JSON.parse(json) as Segment;
      this.post({ type: 'segment', id, segment: { ...s, t0: s.t0 + t0, t1: s.t1 + t0 } });
    };
    const r = JSON.parse(
      mod.transcribe(
        toFloat32(pcm),
        JSON.stringify({
          language: opts.language,
          translate: opts.translate,
          audio_ctx: opts.audioCtx,
          token_timestamps: opts.tokenTimestamps,
          max_len: opts.maxLen,
          single_segment: opts.singleSegment,
          max_chars: opts.maxChars,
          no_context: true,
          time_offset: t0,
          ...(opts.prompt ? { prompt: opts.prompt } : {}),
        }),
      ),
    ) as { error?: string; lang?: string; segments?: Segment[]; cut?: number };
    mod.onSegment = undefined;
    if (r.error) throw new Error(r.error);
    this.post({
      type: 'done',
      id,
      segments: r.segments ?? [],
      lang: r.lang ?? opts.language,
      ms: performance.now() - started,
      ...(r.cut === undefined ? {} : { cut: r.cut }),
    });
  }

  private vad(id: number, pcm: Int16Array, t0: number): void {
    const mod = this.mod;
    if (!mod || this.hears === null) throw new Error('ASR worker used before it could listen');
    if (!this.hears) {
      this.post({ type: 'spans', id, spans: null });
      return;
    }
    const r = JSON.parse(
      mod.vad(toFloat32(pcm), JSON.stringify({ threshold: 0.35, min_silence_ms: 200, pad_ms: 60 })),
    ) as Array<[number, number]> | { error: string };
    if (!Array.isArray(r)) throw new Error(r.error);
    this.post({ type: 'spans', id, spans: r.map(([a, b]) => [a + t0, b + t0]) });
  }

  private detect(id: number, pcm: Int16Array): void {
    const mod = this.need();
    const r = JSON.parse(mod.detect_language(toFloat32(pcm))) as {
      error?: string;
      lang: string;
      p: number;
    };
    if (r.error) throw new Error(r.error);
    this.post({ type: 'lang', id, lang: r.lang, p: r.p });
  }
}
