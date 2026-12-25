/**
 * Hears where somebody speaks in a film, with SubBot's two workers: one reads the sound, the
 * other has the voice detector. They are started when a stretch is first asked for and
 * stopped when no file is compared any more. All files that are compared at a time share them,
 * and what was heard is kept, so the next file for the same film often needs no sound at all.
 */
import type { SyncRequest } from '@subtitledb/core';
import {
  type Ask,
  AsrWorker,
  AudioWorker,
  DEFAULT_VAD_URL,
  LOAD_MS,
  type Plan,
  planFor,
  RATE,
  type Spawn,
  SubbotError,
  sourceOf,
  spawnFrom,
  UNPLAYABLE,
} from '@subtitledb/subbot/listen';
import type { Heard, Span } from './align.js';
import { CLIP } from './plan.js';

export interface EarsDeps {
  /** SubBot's worker script, on the CDN. */
  workerUrl: string;
  /** SubBot's engine, next to it. */
  wasmUrl: string;
  /** Test seam: how a worker is made. */
  spawn?: Spawn;
}

type Request = Pick<SyncRequest, 'media' | 'player' | 'config' | 'signal'>;

/** What is known of a film on the page, kept for the next file. */
export interface Film {
  source: string;
  duration: number;
  heard: Heard[];
  /** The lines of a file that was put in time with it. */
  right?: Span[];
  /** Files that are compared with it now, and what they hear it with. */
  files: number;
  ears?: Ears | undefined;
}

const films = new WeakMap<HTMLMediaElement, Film>();

const sourceFor = ({ media, player, config }: Request) => config.source || sourceOf(media, player);

/** Has `job` done for one file, with the ears that all files for this film share. */
export async function withEars<T>(
  req: Request,
  deps: EarsDeps,
  job: (ears: Ears) => Promise<T>,
): Promise<T> {
  const { media, signal } = req;
  signal?.throwIfAborted();
  const source = sourceFor(req);
  let film = films.get(media);
  if (film?.source !== source) film = { source, duration: 0, heard: [], files: 0 };
  films.set(media, film);
  let stop = () => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal?.reason);
  });
  signal?.addEventListener('abort', stop);
  film.files++;
  film.ears ??= new Ears(film, req, deps);
  try {
    return await Promise.race([stopped, job(film.ears)]);
  } finally {
    signal?.removeEventListener('abort', stop);
    if (!--film.files) film.ears?.close();
  }
}

export class Ears {
  private readonly spawn: Spawn;
  private readonly workers: Array<{ terminate(): void }> = [];
  private plan: Plan | null = null;
  /** The sound, open; and after the host refused the worker, open the way the player asks for it. */
  private audio: Promise<AudioWorker> | null = null;
  private through = false;
  private listener: AsrWorker | null = null;
  private closed = false;
  /** Rejects when the workers are gone: they answer nobody then. */
  private readonly gone: Promise<never>;
  private leave: (why: Error) => void = () => {};

  constructor(
    readonly film: Film,
    private readonly req: Request,
    private readonly deps: EarsDeps,
  ) {
    this.spawn = deps.spawn ?? spawnFrom(deps.workerUrl);
    this.gone = new Promise((_, reject) => {
      this.leave = reject;
    });
    this.gone.catch(() => {});
  }

  /** Starts the workers ahead of the first question, unless what was heard may be enough. */
  start(): void {
    if (!this.film.heard.length) this.audio ??= this.open();
  }

  /** The length of the film in seconds. */
  readonly duration = async (): Promise<number> => {
    const { film } = this;
    film.duration ||= await this.sound(async ({ opened }) => {
      const d = opened?.duration || this.req.media.duration;
      if (d > 0 && d < Number.POSITIVE_INFINITY) return d;
      throw new SubbotError('a live stream has no end to compare with', 'unsupported_container');
    });
    return film.duration;
  };

  async hear(from: number, to: number): Promise<Heard> {
    // A clip is heard from end to end, stretch by stretch. Of a film any sound about there does.
    const whole = this.film.duration >= CLIP * (to - from);
    const { pcm, t0 } = await this.sound((audio) => audio.read(from, to, undefined, whole));
    const listener = this.listener as AsrWorker;
    const speech = await this.answer(listener.ears.then(() => listener.listen(pcm, t0)));
    if (!speech) throw new SubbotError('the voice detector could not be loaded', 'model_download');
    // Not quite what was asked for: whole segments, and less where a stream has a hole.
    const heard = { from: t0, to: t0 + pcm.length / RATE, speech };
    this.film.heard.push(heard);
    return heard;
  }

  close(why: Error = new SubbotError('stopped', 'aborted')): void {
    this.closed = true;
    if (this.film.ears === this) this.film.ears = undefined;
    for (const w of this.workers) w.terminate();
    this.leave(why);
  }

  /** What a worker says, unless it is gone or its host does not answer. */
  private answer<T>(what: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      const why = new SubbotError('no answer within two minutes', 'audio_unreadable');
      timer = setTimeout(() => reject(why), LOAD_MS);
    });
    return Promise.race([this.gone, what, late]).finally(() => clearTimeout(timer));
  }

  /**
   * Has `job` done with the sound. A host may answer the player alone, for a header it sends,
   * a cookie or the page's address: then the page asks for it from there on, as the player does.
   */
  private async sound<T>(job: (audio: AudioWorker) => Promise<T>): Promise<T> {
    if (sourceFor(this.req) !== this.film.source)
      throw new SubbotError('the page plays another film now', 'aborted');
    this.audio ??= this.open();
    const { through } = this;
    try {
      return await this.answer(this.audio.then(job));
    } catch (e) {
      const first = e as SubbotError;
      if (through || this.closed || !this.plan?.ask || UNPLAYABLE.includes(first.code)) throw e;
      if (!this.through) {
        this.through = true;
        this.audio = this.open(this.plan.ask);
      }
      return this.sound(job).catch((again: SubbotError) => {
        if (again.message === first.message) throw first;
        throw new SubbotError(`${first.message}; through the player: ${again.message}`, again.code);
      });
    }
  }

  private open(by?: Ask): Promise<AudioWorker> {
    const audio = this.load(by);
    // Whoever asks for sound is told. Nobody may, when the page has gone on.
    audio.catch(() => {});
    return audio;
  }

  private async load(by?: Ask): Promise<AudioWorker> {
    const { media, player, config } = this.req;
    this.plan ??= planFor(media, player, config.source);
    // At once: the detector loads while the film's index does.
    this.listener ??= this.started(
      new AsrWorker(
        this.spawn,
        {
          wasmUrl: this.deps.wasmUrl,
          modelUrl: null,
          vadUrl: DEFAULT_VAD_URL,
          cacheName: 'subtitledb-subbot',
        },
        () => {},
        (e) => this.close(e),
      ),
    );
    // One that dies is told by its answers: the next way is tried then.
    const audio = this.started(new AudioWorker(this.spawn, () => {}, by));
    await audio.open({ ...this.plan.spec, parts: true });
    return audio;
  }

  private started<W extends { terminate(): void }>(worker: W): W {
    this.workers.push(worker);
    return worker;
  }
}
