/** What is said in a film, window after window, by several workers at a time. */
import { availableParallelism } from 'node:os';
import { languageFamily } from '@subtitledb/core';
import {
  type AsrWorker,
  type Cue,
  cutWindow,
  divides,
  type Heard,
  halves,
  LIVE,
  linesFrom,
  optionsFor,
  partOf,
  RATE,
  SEAM,
  type Stretch,
  speechIn,
} from '@subtitledb/subbot/server';
import { type Deps, modelFile, start } from './engine.js';
import { type Film, open, Sound } from './media.js';
import type { ModelOptions } from './types.js';

type Window = Stretch & { heard: Heard };

/** A window, and what came of it. */
export interface Written {
  window: Window;
  cues: Cue[];
  /** What the model was told is spoken, and what it is written in. */
  told: string;
  lang: string;
  /** Where it sounds more like another language: which, and how many times likelier. */
  likely?: [string, number] | undefined;
  /** The model made nothing of it. */
  lost: boolean;
}

/** What a film is known by: its lines, and the language they are in. */
export type Hearing = Pick<Writer, 'language' | 'lang' | 'windows'>;

/** A language as the models have it: `eng` is `en`, and `pt-BR` is `pt`. */
function codeOf(language: string): string {
  try {
    return languageFamily(new Intl.Locale(language.replace(/_/g, '-')).toString());
  } catch {
    throw new Error(`no language ${language}: a code is meant, en say`);
  }
}

export class Writer {
  /** The language windows are written in: `auto` until two with lines are in the same. */
  language: string;
  /** How many windows with lines are in each. */
  private readonly tongues = new Map<string, number>();
  private readonly ears: AsrWorker;
  private readonly pool: AsrWorker[];
  private readonly idle: AsrWorker[] = [];
  private readonly waiting: Array<(w: AsrWorker) => void> = [];
  private sound: Sound | null = null;
  /** Rejects when a worker is gone: whoever waits for one is answered then. */
  private readonly gone: Promise<never>;
  private leave: (why: Error) => void = () => {};

  private constructor(
    readonly film: Film,
    deps: Deps,
    model: string,
    workers: number,
    language: string,
  ) {
    this.language = language;
    this.gone = new Promise((_, reject) => {
      this.leave = reject;
    });
    this.gone.catch(() => {});
    this.ears = start(deps, this.leave);
    this.pool = Array.from({ length: workers }, () => start(deps, this.leave, model));
    for (const w of this.pool) this.free(w.ready.then(() => w));
  }

  /** Has `job` done with a writer for a film, and stops its workers after it. */
  static async run<T>(
    source: string,
    options: ModelOptions,
    deps: Deps,
    job: (writer: Writer) => Promise<T>,
  ): Promise<T> {
    const english = options.model === 'parakeet';
    const { signal, language = english ? 'en' : undefined } = options;
    const { workers = Math.min(4, Math.ceil(availableParallelism() / 2)) } = options;
    const told = language === undefined ? 'auto' : codeOf(language);
    if (english && told !== 'en') throw new Error('parakeet writes English alone');
    if (!(workers >= 1)) throw new Error(`workers is ${workers}: it has to be 1 or more`);
    signal?.throwIfAborted();
    const film = await open(source, language, signal);
    const model = await modelFile(options);
    signal?.throwIfAborted();
    const writer = new Writer(film, deps, model, workers, told);
    const stop = () => writer.close();
    signal?.addEventListener('abort', stop);
    try {
      return await job(writer);
    } finally {
      signal?.removeEventListener('abort', stop);
      await stop();
    }
  }

  /** The language that is spoken, as far as is known. */
  get lang(): string | null {
    if (this.language !== 'auto') return this.language;
    return [...this.tongues.keys()][0] ?? null;
  }

  async close(): Promise<void> {
    for (const w of [this.ears, ...this.pool]) w.terminate();
    this.leave(new Error('stopped'));
    await this.sound?.close();
  }

  /** Each window that somebody speaks in, in the order of the film, up to `seconds` into it. */
  async *windows(seconds?: number): AsyncGenerator<Written> {
    const cuts = this.cuts(seconds);
    const going: Array<Promise<Written>> = [];
    for (let over = false; ; ) {
      // One more for each worker, so that none waits for the first of them to be handed out.
      while (!over && going.length < 2 * this.pool.length) {
        const { value, done } = await cuts.next();
        if (done) over = true;
        else {
          const written = this.write(value, this.language);
          written.catch(() => {});
          going.push(written);
        }
      }
      const first = going.shift();
      if (!first) return;
      const written = await first;
      this.count(written);
      yield written;
    }
  }

  /** The film cut in windows, each in a pause. */
  private async *cuts(seconds?: number): AsyncGenerator<Window> {
    this.sound = new Sound(this.film, seconds);
    await this.ears.ears;
    for (let at = 0; ; ) {
      const pcm = await this.sound.read(at, LIVE.size);
      const end = at + pcm.length / RATE;
      if (end === at) return;
      const last = end - at < LIVE.size - SEAM;
      const { t1, heard } = cutWindow(pcm, at, end, await this.ears.listen(pcm, at), { last });
      if (heard) yield { t0: at, t1, heard };
      at = t1;
    }
  }

  /** The lines of a window. One that comes to nothing is heard again in halves. */
  async write(window: Window, told: string, half = false): Promise<Written> {
    const { heard, t1 } = window;
    const r = await this.byOne((w) =>
      w.transcribe(heard.pcm, heard.at, t1, optionsFor(heard, told)),
    );
    const { cues, end, lost } = linesFrom(r, heard, t1, 'quality');
    const nothing = lost || !cues.length;
    const again = nothing && !half && divides(heard);
    // It may have broken off after some lines.
    const rest = again ? halves(window) : lost || t1 - end < SEAM ? [] : [partOf(window, end, t1)];
    const more = await Promise.all(rest.map((w) => this.write(w, told, again)));
    return {
      window,
      told,
      lang: r.lang,
      likely: r.likely,
      cues: [...(lost ? [] : cues), ...more.flatMap((w) => w.cues)],
      lost: again ? more.every((w) => w.lost) : lost,
    };
  }

  private count({ lang, cues }: Written): void {
    if (!lang || !cues.length) return;
    const n = (this.tongues.get(lang) ?? 0) + 1;
    this.tongues.set(lang, n);
    if (this.language === 'auto' ? n > 1 : n > (this.tongues.get(this.language) ?? 0))
      this.language = lang;
  }

  /** Has `job` done by a worker that has nothing to do. */
  private async byOne<T>(job: (w: AsrWorker) => Promise<T>): Promise<T> {
    const next = () => new Promise<AsrWorker>((resolve) => this.waiting.push(resolve));
    const w = this.idle.pop() ?? (await Promise.race([this.gone, next()]));
    const done = job(w);
    this.free(
      done.then(
        () => w,
        () => w,
      ),
    );
    return done;
  }

  private free(worker: Promise<AsrWorker>): void {
    worker.then(
      (w) => {
        const next = this.waiting.shift();
        if (next) next(w);
        else this.idle.push(w);
      },
      () => {},
    );
  }
}

/** Seconds of speech in a window. */
export const spoken = ({ window }: Written): number => speechIn(window.heard);
