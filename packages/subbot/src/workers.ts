/**
 * The main-thread side of the workers: spawning, and typed request/response over
 * postMessage with ids.
 *
 * The worker script is on the CDN, another origin from the page, and a Worker will
 * not take a cross-origin URL. A blob module that imports it will: the import is an
 * ordinary cross-origin module fetch, CORS-checked like every other chunk, and the
 * module's own relative imports resolve against its real URL. The glue's `.wasm`
 * is never found relative to the blob; its URL is passed in and the bytes fetched
 * by hand.
 */
import type {
  Answer,
  AsrOptions,
  FromAsr,
  FromAudio,
  SourceSpec,
  ToAsr,
  ToAudio,
  Wanted,
} from './asr/protocol.js';
import type { AudioCodec } from './audio/codec.js';
import type { Segment } from './cues.js';
import { SubbotError } from './errors.js';

export interface WorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type Spawn = () => WorkerLike;

export function spawnFrom(workerUrl: string): Spawn {
  return () => {
    const program = `import ${JSON.stringify(workerUrl)};`;
    const url = URL.createObjectURL(new Blob([program], { type: 'text/javascript' }));
    const worker = new Worker(url, { type: 'module' }) as unknown as WorkerLike;
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return worker;
  };
}

function messageOf(ev: unknown): string {
  if (ev && typeof ev === 'object' && 'message' in ev) {
    const m = (ev as { message?: unknown }).message;
    if (typeof m === 'string' && m) return m;
  }
  return 'the worker failed';
}

/** Request/response by id over one worker. */
class Client<Out, In extends { type: string; id?: number }> {
  private worker: WorkerLike;
  private nextId = 1;
  private waiting = new Map<
    number,
    {
      resolve: (m: In) => void;
      reject: (e: Error) => void;
      done: (m: In) => boolean;
    }
  >();
  private listeners = new Set<(m: In) => void>();
  dead = false;
  /** Stopped on purpose, as against died. */
  terminated = false;

  constructor(
    spawn: Spawn,
    private readonly onFail: (e: Error) => void,
  ) {
    this.worker = spawn();
    this.worker.onmessage = ({ data }) => this.receive(data as In);
    this.worker.onerror = (ev) => this.fail(new SubbotError(messageOf(ev), 'worker_failed'));
  }

  on(fn: (m: In) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private receive(m: In): void {
    for (const fn of this.listeners) fn(m);
    if (m.id === undefined) {
      if (m.type === 'error') {
        const e = m as { message?: string; code?: string };
        this.fail(
          new SubbotError(
            e.message ?? 'worker error',
            (e.code as SubbotError['code']) ?? 'worker_failed',
          ),
        );
      }
      return;
    }
    const w = this.waiting.get(m.id);
    if (!w) return;
    if (m.type === 'error') {
      this.waiting.delete(m.id);
      const e = m as unknown as { message: string; code?: string };
      w.reject(new SubbotError(e.message, (e.code as SubbotError['code']) ?? 'worker_failed'));
      return;
    }
    if (!w.done(m)) return;
    this.waiting.delete(m.id);
    w.resolve(m);
  }

  private fail(e: Error): void {
    if (this.dead) return;
    this.stop(e);
    this.onFail(e);
  }

  /** No more of it, whichever way it ended: a worker that failed still holds its memory. */
  private stop(e: Error): void {
    this.dead = true;
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.terminate();
    for (const w of this.waiting.values()) w.reject(e);
    this.waiting.clear();
  }

  post(m: Out, transfer: Transferable[] = []): void {
    if (this.dead) return;
    this.worker.postMessage(m, transfer);
  }

  request<T extends In>(make: (id: number) => Out, done: (m: In) => m is T): Promise<T> {
    if (this.dead) {
      return Promise.reject(
        new SubbotError('the worker is gone', this.terminated ? 'aborted' : 'worker_failed'),
      );
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve: resolve as (m: In) => void, reject, done });
      this.worker.postMessage(make(id));
    });
  }

  terminate(): void {
    this.terminated = true;
    if (!this.dead) this.stop(new SubbotError('the worker was stopped', 'aborted'));
  }
}

export interface AsrAssets {
  wasmUrl: string;
  /** Null for the voice detector alone: `ears` settles, `ready` never does. */
  modelUrl: string | null;
  cacheName: string;
}

export type LoadProgress = (what: 'wasm' | 'model', loaded: number, total: number) => void;

export interface Done {
  segments: Segment[];
  lang: string;
  /** Where it sounds more like another language: which, and how many times likelier. */
  likely?: [string, number];
  ms: number;
  /** The model broke off, and its last whole line ends there. */
  cut?: number;
  /** Written before all of the model's words were in. */
  early?: boolean;
}

/**
 * One whisper.cpp instance. `load` false brings the engine up without a model, for a
 * worker started ahead of the click; `load()` then fetches the model when it is
 * wanted. The progress and failure callbacks can be re-pointed by whoever takes such
 * a worker over.
 */
export class AsrWorker {
  private client: Client<ToAsr, FromAsr>;
  readonly ready: Promise<void>;
  /** It can tell where somebody speaks, well before the model is in. */
  readonly ears: Promise<void>;
  /** It can write English, but for the rarer words. */
  readonly early: Promise<void>;
  private rejectReady: ((e: Error) => void) | null = null;
  private loading: boolean;
  busy: { t0: number; t1: number; started: number } | null = null;
  /** The model is in. */
  up = false;
  /** The models are kept on this device: stopping this worker does not cost a download. */
  stored = false;
  onProgress: LoadProgress;

  constructor(
    spawn: Spawn,
    readonly assets: AsrAssets,
    onProgress: LoadProgress,
    public onFail: (e: Error) => void,
    load = true,
  ) {
    this.onProgress = onProgress;
    this.loading = load;
    this.client = new Client<ToAsr, FromAsr>(spawn, (e) => {
      // Gone before its model was in: whoever waits for that hears of it.
      this.rejectReady?.(e);
      this.onFail(e);
    });
    this.ready = new Promise<void>((resolve, reject) => {
      const off = this.client.on((m) => {
        if (m.type === 'progress') this.onProgress(m.what, m.loaded, m.total);
        else if (m.type === 'ready') {
          this.up = true;
          resolve();
        } else if (m.type === 'stored') {
          off();
          this.stored = m.kept;
        } else if (m.type === 'error' && m.id === undefined) {
          off();
          reject(new SubbotError(m.message, 'model_download'));
        }
      });
      this.rejectReady = reject;
    });
    // Observed through work(), not here: a worker stopped before it was ready must not
    // be an unhandled rejection.
    this.ready.catch(() => {});
    const said = (type: FromAsr['type']): Promise<void> => {
      const heard = new Promise<void>((resolve) => {
        const off = this.client.on((m) => {
          if (m.type !== type) return;
          off();
          resolve();
        });
      });
      const either = Promise.race([heard, this.ready]);
      either.catch(() => {});
      return either;
    };
    this.ears = said('listening');
    this.early = said('early');
    this.client.post({ type: 'init', role: 'asr', ...assets, load });
  }

  get dead(): boolean {
    return this.client.dead;
  }

  /** Fetch and load the model, once. `ready` resolves when it is in. */
  load(): void {
    if (this.loading) return;
    this.loading = true;
    this.client.post({ type: 'load' });
  }

  async transcribe(
    pcm: Int16Array,
    t0: number,
    t1: number,
    opts: AsrOptions,
    signal?: AbortSignal,
  ): Promise<Done> {
    this.busy = { t0, t1, started: performance.now() };
    try {
      const m = await this.client.request(
        (id) => {
          signal?.addEventListener('abort', () => this.client.post({ type: 'cancel', id }));
          return { type: 'transcribe', id, pcm, t0, opts };
        },
        (x): x is Extract<FromAsr, { type: 'done' }> => x.type === 'done',
      );
      return m;
    } finally {
      this.busy = null;
    }
  }

  /** The window that comes next, for a worker whose model is on its way. */
  hear(pcm: Int16Array, t0: number, audioCtx: number): void {
    this.client.post({ type: 'hear', pcm, t0, audioCtx });
  }

  /** Where somebody speaks in `pcm`, in file time. */
  async listen(pcm: Int16Array, t0: number): Promise<Array<[number, number]>> {
    const m = await this.client.request(
      (id) => ({ type: 'vad', id, pcm, t0 }),
      (x): x is Extract<FromAsr, { type: 'spans' }> => x.type === 'spans',
    );
    return m.spans;
  }

  terminate(): void {
    this.client.terminate();
    this.rejectReady?.(new SubbotError('the worker was stopped', 'aborted'));
  }
}

export interface Opened {
  duration: number;
  codec: AudioCodec;
  container: string;
  sound: string;
}

/** A request made in the page: `[start, end)` of `url`, or all of it. */
export type Ask = (url: string, range: [number, number] | null, what: Wanted) => Promise<Answer>;

/** What the page has for a request, in milliseconds: until it is answered, and for all of it. */
export const ASK_MS = 30_000;
export const LOAD_MS = 120_000;

/** The audio reader. With `ask` it makes no requests itself: the page does, that way. */
export class AudioWorker {
  private client: Client<ToAudio, FromAudio>;
  opened: Opened | null = null;
  /** The parts of the film there are, where they come from the player. Others have all of it. */
  has: Array<[number, number]> | null = null;
  private onOpened: ((o: Opened) => void) | null = null;
  private onStopped: ((e: Error) => void) | null = null;

  constructor(
    spawn: Spawn,
    onFail: (e: Error) => void,
    private readonly ask?: Ask,
  ) {
    // What goes wrong before it is open is for whoever opens it: there may be another way.
    this.client = new Client<ToAudio, FromAudio>(spawn, (e) =>
      this.opened ? onFail(e) : this.onStopped?.(e),
    );
    this.client.on((m) => {
      if (m.type === 'fetch') void this.fetch(m);
      if (m.type === 'has') this.has = m.spans;
      if (m.type === 'opened') {
        this.opened = m;
        this.onOpened?.(m);
      }
    });
  }

  open(source: SourceSpec): Promise<Opened> {
    return new Promise<Opened>((resolve, reject) => {
      this.onOpened = resolve;
      // Stopped before it opened, by a failure elsewhere: the run must not wait forever.
      this.onStopped = reject;
      const off = this.client.on((m) => {
        if (m.type === 'error' && m.id === undefined) {
          off();
          reject(new SubbotError(m.message, (m.code as SubbotError['code']) ?? 'audio_unreadable'));
        }
      });
      const init = { type: 'init', role: 'audio', source, ask: Boolean(this.ask) } as const;
      this.client.post(init, source.kind === 'fed' ? [source.port] : []);
    });
  }

  private async fetch(m: Extract<FromAudio, { type: 'fetch' }>): Promise<void> {
    let limit: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await Promise.race([
        (this.ask as Ask)(m.url, m.range, m.what),
        new Promise<never>((_, reject) => {
          limit = setTimeout(() => reject(new Error(`${m.url} did not answer`)), LOAD_MS);
        }),
      ]);
      const { body } = answer;
      this.client.post({ type: 'fetched', n: m.n, answer }, typeof body === 'string' ? [] : [body]);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.client.post({ type: 'fetched', n: m.n, answer: null, message });
    } finally {
      clearTimeout(limit);
    }
  }

  /**
   * `signal` aborted, nobody waits for it: what is not under way yet is not fetched. `whole`:
   * any sound about there will do, and none that is fetched is left out.
   */
  read(
    t0: number,
    t1: number,
    signal?: AbortSignal,
    whole = false,
  ): Promise<Extract<FromAudio, { type: 'pcm' }>> {
    return this.client.request(
      (id) => {
        signal?.addEventListener('abort', () => this.client.post({ type: 'cancel', id }));
        return { type: 'read', id, t0, t1, whole };
      },
      (x): x is Extract<FromAudio, { type: 'pcm' }> => x.type === 'pcm',
    );
  }

  trim(keep: Array<[number, number]>): void {
    this.client.post({ type: 'trim', keep });
  }

  terminate(): void {
    this.client.terminate();
    if (!this.opened) this.onStopped?.(new SubbotError('the worker was stopped', 'aborted'));
  }
}
