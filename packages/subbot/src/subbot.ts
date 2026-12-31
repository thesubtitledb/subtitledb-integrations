/**
 * The run: open the audio, warm the models, keep cues ahead of the playhead, fill
 * in the rest of the file behind, and hand a complete WebVTT back at the end.
 *
 * Two tiers. The live tier is one worker with the small model, fed the phrase at the
 * playhead first and then windows of a few phrases, as far ahead as it gets, so the
 * first line is on screen within a second or two of the click and the lead never runs
 * out. The quality tier is a pool with the bigger model and longer windows, started
 * once the live tier has a lead, nearest the playhead first and then from the start of
 * the file; its cues replace the live ones as they land. On a machine too small for both
 * at once the bigger model takes the small one's place, and does from there on what the
 * viewer waits for too; the small one is beside it where that gets lost. Everything heavy
 * is in workers, so the page's thread only ever moves cues around.
 *
 * A window is read, listened to by the voice detector and cut in a pause before the
 * model sees it: silence costs next to nothing, and no word is split between two.
 *
 * The returned promise is the adapter's contract: it resolves with the whole file
 * once every second of it is covered, and the adapter then sets that file as the
 * track's source. Until then the cues are drawn through the track directly.
 *
 * Once the first lines are in, they are looked up in the corpus (`req.identify`, at
 * 30, 60 and 120 words). On a match the run stops, the corpus file replaces the
 * transcription on the track, and the promise resolves with that file instead.
 */
import type {
  Identified,
  IdentifiedText,
  ResolvedTranscribe,
  SpeechCue,
  TranscribeRequest,
  TranscribeState,
} from '@subtitledb/core';
import { candidateLabel, languageFamily, parseVtt, syntheticCandidate } from '@subtitledb/core';
import {
  audioCtxFor,
  MODEL_BYTES,
  MODEL_MS,
  MODELS,
  modelUrl,
  type Quality,
  type TierModels,
} from './asr/models.js';
import { RATE } from './audio/resample.js';
import { type Cue, CueStore, held, type Segment, type Tier } from './cues.js';
import { SubbotError, UNPLAYABLE } from './errors.js';
import { goesOn, IDENTIFY_WORDS, toAsk, wordCount } from './match.js';
import { type Plan, planFor, sourceOf } from './players.js';
import { TrackRenderer } from './render.js';
import {
  ALONE_MS,
  EARLY,
  FAR,
  finished,
  Intervals,
  LEAST,
  LIVE,
  NEAR,
  nextWindow,
  POOL_LEAD,
  QUALITY,
  qualityWorkers,
  ROLL,
  SEAM,
  type Span,
  STEP,
  soFar,
  takesTurns,
  type Window,
  within,
} from './schedule.js';
import { cuesToVtt } from './vtt.js';
import { running, takeWarm, warmUp } from './warm.js';
import {
  after,
  cutWindow,
  divides,
  englishFirst,
  type Heard,
  halves,
  lengthOf,
  linesFrom,
  OTHER,
  oddsOf,
  optionsFor,
  type Stretch,
  speechIn,
  together,
  trust,
  whole,
} from './window.js';
import {
  type Ask,
  type AsrAssets,
  AsrWorker,
  AudioWorker,
  type Done,
  type Opened,
  type Spawn,
  spawnFrom,
} from './workers.js';

export interface RunDeps {
  /** The worker script, on the CDN. */
  workerUrl: string;
  /** The whisper.cpp build, next to it. */
  wasmUrl: string;
  /** Test seam: how a worker is made. */
  spawn?: Spawn;
  cacheName?: string;
  /**
   * Draws the lines, each time there are others: all of them, as long as they stay on screen.
   * With it nothing is added to the video, whose player may turn off a track that is not its own.
   */
  draw?: (cues: Cue[]) => void;
  /**
   * So many seconds ahead of the viewer it stays, and leaves out what they skipped: for a file
   * that is loaded a second time to be heard. All of the film without it.
   */
  lead?: number;
  /**
   * It is a broadcast, of which there is what its player was given: heard from where the viewer
   * is, for as long as more comes. Nothing before that is waited for.
   */
  live?: boolean;
}

export type SubbotState = TranscribeState;

/** The fields of the resolved config this engine reads beyond the core ones. */
interface Config {
  model: string;
  task: 'transcribe' | 'translate';
  language: string;
  source?: string;
  quality?: Quality;
  models?: string;
  status?: boolean;
  onState?: (s: SubbotState) => void;
}

/** The models of each tier for a config: an explicit model is one tier, else what `quality` names. */
export function tiersFor(cfg: Pick<Config, 'model' | 'quality'>): TierModels {
  if (cfg.model && cfg.model !== 'auto') return { live: cfg.model, quality: null, english: null };
  return MODELS[cfg.quality ?? 'balanced'];
}

function assetsFor(model: string, base: string | undefined, deps: RunDeps): AsrAssets {
  return {
    wasmUrl: deps.wasmUrl,
    modelUrl: modelUrl(model, base),
    cacheName: deps.cacheName ?? 'subtitledb-subbot',
  };
}

/**
 * Where a window cannot be interrupted: a live one far from where a seek went is finished when
 * no more work than this is left.
 */
const RESTART_MS = 1500;
/** Whether a worker sees to its messages in the middle of a window. */
const interrupts = () => 'promising' in WebAssembly;
/** A seek this soon after the last one is the bar being dragged: where it rests counts. */
const REST_MS = 200;
/**
 * Failures in a row before the run gives up, each wait twice the last up to half a minute:
 * three minutes in all, as a connection comes back and the viewer's player goes on with it.
 * Seven seconds while nothing has been read yet.
 */
const TRIES = 10;
const FIRST_TRIES = 3;
/** How often to look whether the viewer listens to another soundtrack. */
const LOOK_MS = 1000;
/**
 * Seconds of sound the English model may be unsure of over what it was sure of. In seven
 * English films it is 10 at the most, in a German and a Spanish one 45 within the first minute.
 */
const DOUBT = 45;
/**
 * Seconds in English over those in another language before its own model is fetched after all.
 * And how long that one may be lost where the small model would have to go on alone. It comes in
 * beside it before that.
 */
const GOES_ON = 120;
/**
 * Seconds that have to be left for a model to be fetched, or half of a short film. A song under
 * the credits is not worth that.
 */
const WORTH = 300;
/** Of a broadcast this much behind the viewer is kept to be heard again, in seconds. */
const BEHIND = 300;
/**
 * The most milliseconds a second of a broadcast may take the small model, for it to be written
 * again and again while it is said.
 */
const ROLLS_MS = 300;
type Read = ReturnType<AudioWorker['read']>;
/** A stretch of the file as it was read, and where somebody speaks in it, in file time. */
interface Sound {
  t0: number;
  pcm: Int16Array;
  /** Of the film, as far as is known by now. */
  duration: number;
  spans: Span[];
}

/** A stretch of the file cut for one tier. */
interface Job extends Stretch {
  tier: Tier;
  /** The soundtrack it is of. */
  track: string;
  /** What it is written in, where nothing said in it will change that. */
  lang?: string;
  /** Half of a window that came to nothing. */
  half?: boolean;
  /** Aborted when the viewer goes where another stretch comes first. */
  drop: AbortController;
}

export class Subbot {
  private readonly media: HTMLMediaElement;
  private readonly cfg: Config;
  private readonly signal: AbortSignal | undefined;
  private readonly spawn: Spawn;
  private readonly store = new CueStore();
  /** Null: the host draws the lines. */
  private readonly renderer: TrackRenderer | null;
  private readonly lead: number;
  private readonly covered = new Intervals(SEAM);
  private readonly qualityCovered = new Intervals(SEAM);
  private inflight: Job[] = [];
  /** What each tier needs after the window it is on: read meanwhile, and listened to if possible. */
  private readonly ahead: Partial<
    Record<Tier, Window & { read: Read; sound: Promise<Sound> | null; stop: AbortController }>
  > = {};
  /** The window each tier is cutting: the next one starts where it ends. */
  private readonly cutting: Record<Tier, Promise<unknown>> = {
    live: Promise.resolve(),
    quality: Promise.resolve(),
  };
  private plan: Plan | null = null;
  private audio: AudioWorker | null = null;
  /** Those that are being opened. */
  private readonly opening = new Set<AudioWorker>();
  /** The soundtrack that is read, and what the player said of the one that is on. */
  private track = '';
  private told: string | undefined;
  private looking: ReturnType<typeof setInterval> | undefined;
  /** Set once the file is handed over: leaves the element alone from there on. */
  private leave: (() => void) | null = null;
  /** Whether the page makes the requests for it, as the player does. */
  private through = false;
  private switching: Promise<void> | null = null;
  private live: AsrWorker | null = null;
  private pool: AsrWorker[] = [];
  /** The model they have, or are to have. None before the first one. */
  private bigger = '';
  /** What is lost on the way is null from there on. */
  private readonly models: TierModels;
  /** Workers for the bigger model beside the small one. */
  private readonly beside: number;
  /**
   * The bigger model takes the small one's place, with one worker more for it, and has it beside
   * it where it gets lost.
   */
  private turns: boolean;
  /** The language most of the film is in, once two windows agree on one. */
  private language: string | null = null;
  /** The middle of each window that gave lines, and the language it was heard in. */
  private tongues: Array<[number, string]> = [];
  /** What a window was clearly in, while none is known. */
  private readonly clear = new Set<string>();
  /** What the windows of a tier sound like, and how many times more than what they are in. */
  private sounds: Record<Tier, Array<{ span: Span; lang: string; odds: number; few: boolean }>> = {
    live: [],
    quality: [],
  };
  private duration = 0;
  private seeks = 0;
  private soughtAt = Number.NEGATIVE_INFINITY;
  private dragged = false;
  private stopped = false;
  /** Captions off in the browser's menu: no new windows until the row is picked again. */
  private paused = false;
  private failure: Error | null = null;
  private readonly sleepers = new Set<() => void>();
  /** Windows written with the commonest words alone: once more when the others are in. */
  private readonly rough: Span[] = [];
  /** What the English model has done since it was first in doubt, and the window before. */
  private readonly doubted: Span[] = [];
  /** How often one bigger model has made way for the other, from where the English one did well. */
  private swaps = 0;
  /** Seconds the English one has been sure of since it came. */
  private sure = 0;
  /** How far what is not for the model they have outweighs what is, in seconds. */
  private doubt = 0;
  /** The stretch that the English model gave up. */
  private left: Span[] = [];
  /** Whether the small model could not be had again. */
  private gone = false;
  /** Whether this device was quick enough to go on without it when the models changed. */
  private able = false;
  /**
   * Milliseconds the small model takes per second of audio, going by the front tier: the bigger
   * one takes `times` as long. 0 until its first window is done.
   */
  private rate = 0;
  /** What was written last of a sentence that went on. */
  private said: { segments: Segment[]; heard: Heard; edge: number; lang: string } | null = null;
  private firstCueAt: number | null = null;
  private readonly startedAt = performance.now();
  /** What has come in of what, by file. */
  private readonly loaded: Record<string, [number, number]> = {};
  private asked = 0;
  /** The lookup in the air, if any. A run that finishes waits for it. */
  private lookup: Promise<void> | null = null;
  private swapped: IdentifiedText | null = null;
  /** A match waiting for the words after it to agree. */
  private pending: { r: IdentifiedText; key: string; asked: SpeechCue[] } | null = null;
  /** Title, season and episode of matches the words after did not bear out. */
  private readonly rejected = new Set<string>();

  constructor(
    private readonly req: TranscribeRequest,
    private readonly deps: RunDeps,
  ) {
    this.media = req.media;
    this.cfg = req.config as unknown as Config;
    this.signal = req.signal;
    this.spawn = deps.spawn ?? spawnFrom(deps.workerUrl);
    this.lead = deps.lead ?? Number.POSITIVE_INFINITY;
    this.models = { ...tiersFor(this.cfg) };
    // The page's word stands: the English model has no part in a film in another language.
    if (!['en', 'auto'].includes(this.spoken())) this.models.english = null;
    // Known before it begins to come in, or the share told would fall back when it does.
    this.loaded.model = [0, MODEL_BYTES[this.models.live] ?? 0];
    // Without a bigger model the live tier covers the file itself, and is what completion
    // waits for.
    const { hardwareConcurrency, deviceMemory, maxTouchPoints } = navigator as {
      deviceMemory?: number;
    } & Navigator;
    this.beside = qualityWorkers(hardwareConcurrency || 2, deviceMemory);
    // A seek must not wait for the end of a window that takes the bigger model long. And only the
    // small one writes a broadcast while it is said.
    this.turns =
      interrupts() &&
      takesTurns(deviceMemory, maxTouchPoints > 0) &&
      !(this.beside && this.deps.live);
    if (!this.poolSize) this.models.quality = null;
    const row = syntheticCandidate(this.cfg.language);
    const { draw } = this.deps;
    this.renderer = draw
      ? null
      : new TrackRenderer(
          this.media,
          candidateLabel(row),
          row.subtitle.language,
          this.cfg.status !== false,
          (off) => this.setPaused(off),
        );
    this.store.listen((added, removed) => {
      this.renderer?.apply(added, removed);
      draw?.(held(this.store.cues));
      if (added.length && this.firstCueAt === null) {
        this.firstCueAt = performance.now() - this.startedAt;
      }
      this.verify(false);
      this.maybeIdentify();
    });
  }

  private emit(s: SubbotState): void {
    try {
      this.cfg.onState?.(s);
    } catch {
      // A listener's bug is not the run's.
    }
    if (s.state === 'loading' && s.step !== 'audio') {
      this.req.onProgress?.({ phase: s.step, loaded: s.loaded, total: s.total });
    } else if (s.state === 'live') {
      this.req.onProgress?.({ phase: 'transcribe', loaded: s.covered, total: s.duration });
    }
  }

  /** Ask the corpus for these lines once enough words are in. One lookup at a time. */
  private maybeIdentify(): void {
    const ask = this.req.identify;
    const need = IDENTIFY_WORDS[this.asked];
    if (!ask || need === undefined || this.lookup || this.pending || this.swapped || this.stopped)
      return;
    if (this.cfg.task !== 'transcribe') return;
    const lang = this.language ?? (this.cfg.language === 'auto' ? null : this.cfg.language);
    if (!lang || wordCount(this.store.cues) < need) return;
    this.asked++;
    const { track } = this;
    const cues = toAsk(this.store.cues);
    // The session reports a failed lookup and answers null; either way the
    // transcription carries on.
    this.lookup = ask(lang, cues)
      .then((r) => {
        if (!r || this.stopped || track !== this.track) return;
        const id = r.identified;
        const key = `${id.imdb_id}:${id.season}:${id.episode}`;
        if (this.rejected.has(key)) return;
        if (!r.reference) {
          this.swapIn(r);
          return;
        }
        this.pending = { r, key, asked: cues };
        this.verify(false);
      })
      .catch(() => {})
      .finally(() => {
        this.lookup = null;
        this.maybeIdentify();
      });
  }

  /**
   * Show the pending match once enough later words agree with it; drop it once enough
   * do not. `final`: no more words are coming, so decide on what there is.
   */
  private verify(final: boolean): void {
    const p = this.pending;
    if (!p || this.swapped || this.stopped) return;
    const right = goesOn(p.r.reference ?? [], p.asked, this.store.cues);
    if (right) {
      this.pending = null;
      this.swapIn(p.r);
    } else if (right === false || final) {
      this.pending = null;
      this.rejected.add(p.key);
      if (!final) this.maybeIdentify();
    }
  }

  /** The corpus file replaces the transcription on the track, and the run stops. */
  private swapIn(r: IdentifiedText): void {
    this.swapped = r;
    const cues = parseVtt(r.text).map((c) => ({
      start: c.start / 1000,
      end: c.end / 1000,
      text: c.text,
      tier: 'quality' as const,
    }));
    this.store.clear();
    this.store.replace(0, Number.POSITIVE_INFINITY, cues, 'quality');
    this.stop();
  }

  /** The run is over: an adapter shows the file from here, or the run's track does. */
  private finish(word: string, source: string): void {
    this.renderer?.handover(word);
    const leave = () => {
      clearInterval(this.looking);
      for (const w of this.opening) w.terminate();
      this.renderer?.dispose();
      this.signal?.removeEventListener('abort', leave);
      this.media.removeEventListener('loadstart', onSource);
    };
    const onSource = () => {
      if (sourceOf(this.media, this.req.player) !== source) leave();
    };
    this.signal?.addEventListener('abort', leave, { once: true });
    this.media.addEventListener('loadstart', onSource);
    this.leave = leave;
    // Nobody to tell of another soundtrack, or a player that tells of none.
    if (!this.req.again || this.told === undefined) clearInterval(this.looking);
  }

  private finishSwap(
    r: IdentifiedText,
    source: string,
  ): { text: string; format: 'vtt'; identified: Identified } {
    this.emit({ state: 'identified', identified: r.identified });
    this.finish('Matched', source);
    // One in the viewer's own language goes with any soundtrack.
    if (r.identified.sub_id !== r.identified.matched_sub_id) clearInterval(this.looking);
    return { text: r.text, format: 'vtt', identified: r.identified };
  }

  private progress(what: string, loaded: number, total: number): void {
    this.loaded[what] = [loaded, total];
    let l = 0;
    let t = 0;
    for (const [a, b] of Object.values(this.loaded)) {
      l += a;
      t += b;
    }
    // Of a model given by its address nobody knows the size until it comes.
    if (Object.values(this.loaded).some(([, b]) => !b)) t = 0;
    const step = what === 'wasm' ? 'engine' : 'model';
    this.emit({ state: 'loading', step, loaded: l, total: t });
    this.renderer?.status('Downloading', t > 0 ? Math.min(0.99, l / t) : 0);
  }

  private assets(model: string): AsrAssets {
    return assetsFor(model, this.cfg.models, this.deps);
  }

  /** The worker warmed ahead of the click, if it is for this run's live model. */
  private adoptWarm(): AsrWorker | null {
    const w = takeWarm(this.assets(this.models.live));
    if (!w) return null;
    w.onProgress = (what, l, t) => this.progress(what, l, t);
    w.onFail = (e) => this.fail(e);
    w.load();
    return w;
  }

  private spawnAsr(model: string, report: boolean, onFail = (e: Error) => this.fail(e)): AsrWorker {
    return new AsrWorker(
      this.spawn,
      this.assets(model),
      report ? (what, l, t) => this.progress(what, l, t) : () => {},
      onFail,
    );
  }

  private fail(e: Error): void {
    if (this.stopped) return;
    this.failure = e;
    this.stop();
  }

  private stop(): void {
    this.stopped = true;
    this.wake();
    this.live?.terminate();
    for (const w of this.pool) w.terminate();
    this.pool = [];
    for (const w of this.opening) w.terminate();
    this.audio?.terminate();
    this.media.removeEventListener('seeking', this.onSeek);
  }

  private setPaused(paused: boolean): void {
    if (this.stopped || paused === this.paused) return;
    this.paused = paused;
    if (paused) {
      this.renderer?.status(null);
      this.emit({ state: 'paused' });
      return;
    }
    // Back on: from where the viewer is now.
    this.wake();
  }

  private readonly onSeek = (): void => {
    const now = performance.now();
    this.dragged = now - this.soughtAt < REST_MS;
    this.soughtAt = now;
    this.seeks++;
    for (const job of this.inflight) {
      if (this.first(job)) continue;
      job.drop.abort();
      this.ahead[job.tier]?.stop.abort();
      delete this.ahead[job.tier];
    }
    const live = this.live;
    const b = live?.busy;
    if (live && b && !interrupts()) {
      const expect = (b.t1 - b.t0) * this.rate;
      const remaining = expect - (performance.now() - b.started);
      const far = Math.abs(this.media.currentTime - b.t0) > FAR;
      // A window far from where the viewer went is not worth finishing, unless it is all
      // but done. Terminating is the only way to stop a decode here.
      if (far && live.stored && remaining > RESTART_MS) {
        live.terminate();
        this.live = this.spawnAsr(this.models.live, false);
      }
    }
    this.wake();
  };

  /** Where the sound is now, and which of the soundtracks: the page's word goes first. */
  private where(): Plan {
    const { language, source } = this.cfg;
    const plan = planFor(this.media, this.req.player, source);
    if (language !== 'auto') plan.spec.sound = { lang: language };
    return plan;
  }

  private async openAudio(): Promise<void> {
    const plan = this.where();
    this.plan = plan;
    this.told = JSON.stringify(plan.spec.sound);
    this.emit({ state: 'loading', step: 'audio', loaded: 0, total: 1 });
    await this.open(plan).then(
      (audio) => this.use(audio),
      (e: SubbotError) => this.byPlayer(e),
    );
  }

  /** Opens the audio, asked for `by` the page or by the worker itself. */
  private async open({ spec }: Plan, by?: Ask): Promise<AudioWorker> {
    const audio = new AudioWorker(this.spawn, (e) => this.fail(e), by);
    this.opening.add(audio);
    try {
      await audio.open(spec);
      return audio;
    } finally {
      this.opening.delete(audio);
    }
  }

  /** Reads `audio` from here on. */
  private use(audio: AudioWorker): void {
    const { duration, sound } = audio.opened as Opened;
    this.audio?.terminate();
    this.audio = audio;
    this.track = sound;
    const d = duration || (this.deps.live ? 0 : this.media.duration);
    this.duration ||= Number.isFinite(d) && d > 0 ? d : 0;
  }

  /**
   * Has the viewer changed to another soundtrack? A run starts over with that one. One that
   * is over tells whoever asked for it.
   */
  private async look(): Promise<void> {
    let plan: Plan;
    try {
      plan = this.where();
    } catch {
      // Between two films.
      return;
    }
    const was = this.told;
    const told = JSON.stringify(plan.spec.sound);
    if (told === was || this.opening.size) return;
    this.told = told;
    try {
      const audio = await this.open(plan, this.through ? plan.ask : undefined);
      // The same one by another name, or one that is not in the stream.
      if (audio.opened?.sound === this.track) audio.terminate();
      else if (this.leave) {
        audio.terminate();
        this.leave();
        this.req.again?.();
      } else if (this.swapped || this.complete()) {
        // In its last moments, with nobody to tell yet: looked at again.
        audio.terminate();
        this.told = was;
      } else {
        this.plan = plan;
        this.startOver();
        this.use(audio);
        this.wake();
      }
    } catch (e) {
      // The run ended meanwhile: looked at again, for whoever has its file.
      if ((e as SubbotError).code === 'aborted') this.told = was;
      else console.warn('SubBot stays with the soundtrack it has:', (e as Error).message);
    }
  }

  /** What was heard so far is of another soundtrack. */
  private startOver(): void {
    for (const { drop } of this.inflight) drop.abort();
    this.inflight = [];
    for (const tier of ['live', 'quality'] as const) {
      this.ahead[tier]?.stop.abort();
      delete this.ahead[tier];
    }
    for (const w of this.pool.splice(0)) w.terminate();
    const { covered, qualityCovered, rough, doubted } = this;
    for (const list of [covered.spans, qualityCovered.spans, rough, doubted]) list.length = 0;
    this.doubt = 0;
    this.sure = 0;
    this.swaps = 0;
    this.gone = false;
    this.left = [];
    this.duration = 0;
    this.language = null;
    this.tongues = [];
    this.clear.clear();
    this.sounds = { live: [], quality: [] };
    this.asked = 0;
    this.pending = null;
    this.rejected.clear();
    this.store.clear();
    if (!this.paused && this.live?.up) {
      this.renderer?.status('Listening');
      this.emit({ state: 'listening' });
    }
    this.takeBack();
    this.bigger = '';
  }

  /** How many workers the bigger model has. */
  private get poolSize(): number {
    return this.beside + Number(this.turns);
  }

  /** The tier that does what the viewer waits for. */
  private get front(): Tier {
    return this.live?.dead ? 'quality' : 'live';
  }

  /** How many times as long as the small model a bigger one takes. */
  private times(model = this.bigger): number {
    const { live } = this.models;
    return (MODEL_MS[model || live] ?? 1) / (MODEL_MS[live] ?? 1);
  }

  /** Whether a bigger model could do all of it alone. */
  private alone(model: string): boolean {
    return this.rate > 0 && this.rate * this.times(model) < ALONE_MS;
  }

  /** Whether enough is left to fetch another model for, with `again` seconds to be done again. */
  private worth(again = 0): boolean {
    return this.end - this.qualityCovered.total() + again >= Math.min(WORTH, this.end / 2);
  }

  /** The bigger model takes the small one's place. */
  private handOver(): void {
    this.live?.terminate();
    this.ahead.live?.stop.abort();
    delete this.ahead.live;
  }

  /**
   * The small model again, where the bigger one had taken its place. If it cannot be had the
   * bigger one goes on alone, and what that gets lost in is left out.
   */
  private takeBack(): void {
    const { live } = this;
    if (this.front === 'live') return;
    const again = this.spawnAsr(this.models.live, false, (e) => {
      if (!this.models.quality) return this.fail(e);
      console.warn('SubBot goes on without the small model:', e.message);
      this.gone = true;
      again.terminate();
      this.live = live;
      if (this.duration && finished(this.qualityCovered, this.duration)) {
        this.rough.length = 0;
        this.covered.add(0, this.duration);
      }
      this.wake();
    });
    this.live = again;
    this.whenUp(again);
  }

  /** What there is to do once the small model is in. */
  private whenUp({ ready }: AsrWorker): void {
    ready.then(
      () => {
        for (const [a, b] of this.rough.splice(0)) this.covered.remove(a, b);
        this.wake();
        if (this.stopped || this.firstCueAt !== null) return;
        this.renderer?.status('Listening');
        this.emit({ state: 'listening' });
      },
      () => {},
    );
  }

  /**
   * The host may answer the player alone, for a header it sends, a cookie or the page's
   * address, and some let anybody have the playlist and not what it names. Opens the audio
   * the player's way after `e`, or throws what went wrong.
   */
  private async byPlayer(e: SubbotError): Promise<void> {
    const plan = this.plan as Plan;
    const { ask } = plan;
    if (!ask || this.through || this.stopped || UNPLAYABLE.includes(e.code)) throw e;
    // Both tiers may have been refused.
    this.switching ??= this.open(plan, ask)
      .then((audio) => (plan === this.plan ? this.use(audio) : audio.terminate()))
      .finally(() => {
        this.switching = null;
      });
    await this.switching.catch((again: SubbotError) => {
      if (again.message === e.message) throw e;
      throw new SubbotError(`${e.message}; through the player: ${again.message}`, again.code);
    });
    this.through = true;
  }

  /** The end of the file, or of time while nobody has said. */
  private get end(): number {
    return this.duration || Number.POSITIVE_INFINITY;
  }

  /**
   * What a tier counts as taken: what is covered and its own windows in flight. Not the
   * other tier's: a quality window at the playhead takes many times longer than a live one,
   * and a live tier that stepped round it left the viewer waiting on the big model.
   */
  private taken(tier: Tier, but?: Job): Intervals {
    const iv = new Intervals(SEAM);
    const base = tier === 'live' ? this.covered : this.qualityCovered;
    iv.spans = base.spans.map((s) => [s[0], s[1]] as Span);
    for (const w of this.inflight) if (w.tier === tier && w !== but) iv.add(w.t0, w.t1);
    return iv;
  }

  private complete(): boolean {
    if (!this.duration || this.rough.length) return false;
    // Nobody was there for the start of a broadcast.
    const from = this.deps.live ? this.media.currentTime : 0;
    return this.done.every((tier) => finished(tier, this.duration, from));
  }

  /** What each tier there is has done. */
  private get done(): Intervals[] {
    return this.models.quality ? [this.covered, this.qualityCovered] : [this.covered];
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const up = () => {
        clearTimeout(t);
        this.sleepers.delete(up);
        resolve();
      };
      const t = setTimeout(up, ms);
      this.sleepers.add(up);
    });
  }

  private wake(): void {
    for (const up of this.sleepers) up();
  }

  /**
   * The next stretch for a tier, read and cut. One at a time in each tier: where one is
   * cut is where the next one starts. Null when there is nothing to do now.
   */
  private cut(tier: Tier, worker: AsrWorker): Promise<Job | null> {
    const run = () => this.cutNext(tier, worker);
    const next = this.cutting[tier].then(run, run);
    this.cutting[tier] = next;
    return next;
  }

  /**
   * The seconds of audio the front tier gets through in half the time until the viewer
   * is where the lines end. Next to nothing with the viewer waiting: a phrase, then.
   * Whole windows, which read better, once there is a lead. The first window is a phrase
   * whatever the lead: nobody knows yet how fast this device is.
   */
  private afford(): number {
    if (!this.rate) return LEAST;
    const t = this.media.currentTime;
    // What another worker is at counts: this one has until then for the next.
    const until = Math.max(...[...this.done, this.taken(this.front)].map((iv) => iv.until(t)));
    // With all of it done to the end nobody waits.
    if (until > this.end - SEAM) return LIVE.size;
    const rate = this.front === 'live' ? this.rate : this.rate * this.times();
    return Math.max(LEAST, (1000 * (until - t)) / 2 / rate);
  }

  /** How far ahead of the viewer there is sound: all the way, but in what a player feeds. */
  private fed(): number {
    const has = this.audio?.has;
    if (!has) return Number.POSITIVE_INFINITY;
    const t = this.media.currentTime;
    return Math.max(0, (has.find(([a, b]) => a <= t + SEAM && b > t)?.[1] ?? t) - t);
  }

  /** Whether the small model is as far ahead of the viewer as a bigger one waits for. */
  private hasLead(): boolean {
    const t = this.media.currentTime;
    const loaded = this.fed();
    const lead = Math.min(POOL_LEAD, Math.max(SEAM, loaded - within(loaded)));
    return this.covered.until(t) >= Math.min(t + lead, this.end - SEAM);
  }

  /** What a tier does next, for where the viewer is. `but`: were that window not in flight. */
  private pick(tier: Tier, but?: Job, lead = this.lead): (Window & { afford: number }) | null {
    const plan = { ...(tier === 'live' ? LIVE : QUALITY), lead };
    const afford = tier === this.front && !but ? this.afford() : plan.size;
    const t = this.media.currentTime;
    const rolls = tier === 'live' && this.rolls();
    const after = this.qualityCovered.spans.map(([a, b]): Span => [Math.max(a, t), b]);
    const w = nextWindow(
      t,
      this.taken(tier, but),
      this.duration,
      {
        ...plan,
        size: rolls ? ROLL : Math.min(plan.size, 2 * afford + 2, within(this.fed())),
      },
      // With no quality tier the live worker fills the rest of the file itself, and what that
      // one got lost in once it is through. It waits for the language, which may take more than
      // there is from the playhead on.
      lead === Number.POSITIVE_INFINITY &&
        !this.deps.live &&
        (tier === 'quality' ||
          !this.models.quality ||
          this.spoken() === 'auto' ||
          finished(this.qualityCovered, this.duration)),
      // As soon as nobody waits it goes to what the English model gave up, and to what a bigger
      // one got lost in further on.
      tier === 'live' && this.hasLead() ? [...this.left, ...after] : [],
    );
    // What a player was given may begin just before the viewer, and is all there is to read.
    const from = this.audio?.has?.find(([a, b]) => a <= t && b > t)?.[0];
    if (w && from !== undefined && w.t0 < from && t < w.t1) w.t0 = from;
    const upTo = w && this.deps.live ? soFar(w.t0, t, t + this.fed(), rolls ? ROLL : NEAR) : 0;
    if (w && upTo < w.t1 && this.deps.live) {
      w.t1 = upTo;
      delete w.last;
    }
    return w && { ...w, afford };
  }

  /**
   * Whether a broadcast is written while it is said: a sentence from its start on, again and again
   * as more of it comes. Not before the language is known, nor where that takes too long.
   */
  private rolls(): boolean {
    const quick = this.rate > 0 && this.rate <= ROLLS_MS;
    return Boolean(this.deps.live && this.audio?.has) && quick && this.spoken() !== 'auto';
  }

  /**
   * Writes what there is of window `w`, while `sound`, all of it, is waited for. Each time takes
   * the place of the one before. Gives the part that ends in a pause as soon as there is one: that
   * is written once more, and stays.
   */
  private async roll(
    worker: AsrWorker,
    w: Window,
    sound: Promise<Sound>,
    gone: () => Promise<boolean>,
    signal: AbortSignal,
  ): Promise<Stretch | null> {
    let all = false;
    const came = sound.then(
      () => {
        all = true;
      },
      () => {
        all = true;
      },
    );
    let had = w.t0;
    while (!all && !this.stopped && !this.paused && worker.up) {
      const t = this.media.currentTime;
      const edge = Math.min(w.t1, t + this.fed());
      const step = Math.max(STEP, (1.3 * this.rate * (edge - w.t0)) / 1000);
      if (edge - had < step || edge - w.t0 < LEAST || w.t0 - t > EARLY) {
        await Promise.race([came, this.sleep(100)]);
        if (await gone()) return null;
        continue;
      }
      had = edge;
      const { audio, track } = this;
      const got = await this.hear(worker, (audio as AudioWorker).read(w.t0, edge, signal));
      if (all || (await gone())) return null;
      const pcm = got.pcm.subarray(0, Math.max(0, Math.floor((edge - got.t0) * RATE)));
      if (!pcm.length) continue;
      const cut = cutWindow(pcm, got.t0, edge, got.spans, { at: w.at ?? w.t0, whole: true });
      const { heard } = cut;
      if (!heard || cut.paused) return cut;
      const language = this.around([w.t0, edge]);
      const opts = optionsFor(heard, language, this.cfg.task === 'translate');
      const r = await worker.transcribe(heard.pcm, heard.at, edge, opts, signal);
      if (this.stopped || track !== this.track || (await gone())) return null;
      const segments = whole(r.segments, heard, edge);
      const { cues, lost } = linesFrom({ ...r, segments }, heard, edge, 'live');
      if (lost || !cues.length) continue;
      this.said = { segments, heard, edge, lang: r.lang };
      this.store.replace(w.t0, edge, cues, 'live');
    }
    return null;
  }

  /** What was written already of a sentence after `t`, where the one before it ended. */
  private onward(t: number): Cue[] {
    const { said } = this;
    this.said = null;
    if (!said || said.heard.at > t || said.edge < t + SEAM) return [];
    const r = { segments: after(said.segments, t), lang: said.lang, ms: 0 } as Done;
    return linesFrom(r, { ...said.heard, at: t }, said.edge, 'live').cues;
  }

  /** Whether a window in flight is still what its tier would do now. */
  private first(job: Job): boolean {
    const w = this.pick(job.tier, job);
    return w !== null && w.t0 < job.t1 && w.t1 > job.t0;
  }

  /** Until the seek bar rests, when it is being dragged. */
  private async settled(): Promise<void> {
    while (this.dragged && !this.stopped && performance.now() - this.soughtAt < REST_MS)
      await this.sleep(REST_MS);
  }

  /** Where somebody speaks. For a first window the worker can tell before its model is in. */
  private async hear(worker: AsrWorker, read: Read): Promise<Sound> {
    const [got] = await Promise.all([read, worker.ears]);
    const { t0, pcm, duration } = got;
    return { t0, pcm, duration, spans: await worker.listen(pcm, t0) };
  }

  private async cutNext(tier: Tier, worker: AsrWorker): Promise<Job | null> {
    await this.settled();
    let seeks = this.seeks;
    const now = () => this.media.currentTime;
    const was = now();
    const w = this.pick(tier);
    if (!w || this.stopped) return null;
    const audio = this.audio as AudioWorker;
    const { track } = this;
    const next = this.ahead[tier];
    delete this.ahead[tier];
    const had = next?.t0 === w.t0 && next.t1 >= w.t1 ? next : null;
    if (!had) next?.stop.abort();
    const unwanted = had?.stop ?? new AbortController();
    /** Whether the viewer has gone where something else comes first, whatever this one waits for. */
    const gone = async (): Promise<boolean> => {
      if (track !== this.track) return true;
      if (seeks === this.seeks) return false;
      await this.settled();
      seeks = this.seeks;
      const next = this.pick(tier);
      if (this.stopped || (next?.t0 === w.t0 && next.at === w.at)) {
        w.afford = next?.afford ?? w.afford;
        return false;
      }
      unwanted.abort();
      return true;
    };
    /** Waits for `p`, or until the viewer is where something else comes first: false then. */
    const still = async (p: Promise<unknown>, passed = () => false): Promise<boolean> => {
      let done = false;
      const end = p.then(() => {
        done = true;
      });
      end.catch(() => {});
      while (!done) {
        await Promise.race([end, this.sleep(1000)]);
        if ((await gone()) || passed()) return false;
      }
      return true;
    };
    const sound =
      had?.sound ?? this.hear(worker, had?.read ?? audio.read(w.t0, w.t1, unwanted.signal));
    // A part that the player never loads: the viewer has gone past it since.
    const never = () => Boolean(audio.has) && was <= w.t1 && now() > w.t1;
    if (tier === 'live' && this.rolls()) {
      const part = await this.roll(worker, w, sound, gone, unwanted.signal);
      if (part) {
        unwanted.abort();
        sound.catch(() => {});
        return this.take(worker, { tier, ...part });
      }
    }
    if (!(await still(sound, never))) {
      unwanted.abort();
      return this.cutNext(tier, worker);
    }
    const { t0, pcm: got, duration, spans: said } = await sound;
    // The lengths in a playlist can add up to less than there is.
    if (this.duration || this.deps.live) this.duration = Math.max(this.duration, duration);
    // The last codec frame runs on into the next window. One that is done already would
    // lose its first line to this one.
    const pcm = got.subarray(0, Math.max(0, Math.floor((w.t1 - t0) * RATE)));
    // A hole in a broadcast, or its end.
    if (!pcm.length && this.deps.live) {
      this.mark(tier, w.t0, this.duration ? Math.max(w.t1, this.duration) : w.t1, true);
      return null;
    }
    // A file that does not say how long it is ends where nothing more comes.
    if (!pcm.length && !this.duration) {
      this.duration = Math.max(SEAM, w.t0);
      return null;
    }
    const cut = cutWindow(pcm, t0, w.t1, said, {
      at: w.at ?? w.t0,
      last: w.last === true,
      ...(w.afford < LIVE.size / 2 ? { soon: w.afford } : {}),
    });
    const { heard, t1 } = cut;
    if (heard && !worker.up) {
      // The half of the model that listens comes first and is given the window, and English is
      // written before the last words are in. Watched on past it meanwhile, it is the next one.
      worker.hear(heard.pcm, heard.at, audioCtxFor(lengthOf(heard)));
      const passed = () =>
        now() > Math.max(was, t1 - LEAST) + LEAST / 2 && now() < this.end - LEAST;
      const enough = ['en', 'auto'].includes(this.spoken()) ? worker.early : worker.ready;
      if (!(await still(enough, passed)) || passed()) return this.cutNext(tier, worker);
    }
    return this.take(worker, { tier, ...cut });
  }

  /** The language windows are written in: `auto` until it is known. */
  private spoken(): string {
    const { language } = this.cfg;
    return this.language ?? (language === 'auto' ? language : languageFamily(language));
  }

  /** How many windows that gave lines are in a language: two for one to be written again in it. */
  private written(lang: string | null): number {
    return this.tongues.filter(([, x]) => x === lang).length;
  }

  /** The language spoken around a window: that of two of the three nearest to it. */
  private around([t0, t1]: Span): string {
    const far = (t: number) => Math.abs(t - (t0 + t1) / 2);
    const [a, b, c] = [...this.tongues].sort(([x], [y]) => far(x) - far(y)).map(([, lang]) => lang);
    if (a && (a === b || a === c)) return a;
    return b && b === c ? b : this.spoken();
  }

  /**
   * What a window sounds like most, and how many times more than what it was written in. True
   * when it is to be written again in that language: it and those next to it that sound like
   * it are sure enough together, or what is around it is in it by now. So are they then.
   */
  private other(tier: Tier, span: Span, lang: string, odds: number, speech: number): boolean {
    const few = speech < OTHER.speech;
    const it = { span, lang, few, odds: oddsOf(odds, speech) };
    const before = this.sounds[tier].filter((w) => w.span[1] <= span[0]);
    const after = this.sounds[tier].filter((w) => w.span[0] >= span[1]);
    this.sounds[tier] = [...before, it, ...after];
    const run = [it];
    for (const side of [before.reverse(), after])
      for (const w of side) {
        if (w.lang === lang) run.push(w);
        // A few words end the run of others as short, and not where they are in a third language.
        else if (!w.few || (few && w.odds === 1)) break;
      }
    const times = (l: Array<{ odds: number }>) => together(l.map((w) => w.odds));
    const sure = this.sounds[tier].filter((w) => w.lang === lang && w.odds >= OTHER.known);
    const known = this.written(lang) > 1 || times(sure) >= OTHER.film;
    if (times(run) < (known ? OTHER.known : OTHER.odds) && this.around(span) !== lang) return false;
    // Those from before it was known as well.
    for (const w of known ? new Set([...run, ...sure]) : run) {
      const [a, b] = w.span;
      if (w.odds > 1 && w !== it) {
        (tier === 'live' ? this.covered : this.qualityCovered).remove(a, b);
        // Twice, so that this is what it is told when it is its turn again.
        const now: [number, string] = [(a + b) / 2, lang];
        this.tongues = [...this.tongues.filter(([t]) => t < a || t >= b), now, now];
      }
      w.odds = 1;
    }
    return odds > 1;
  }

  private take(worker: AsrWorker, job: Omit<Job, 'drop' | 'track'>): Job {
    const drop = new AbortController();
    const taken = { ...job, track: this.track, drop };
    this.inflight.push(taken);
    const next = job.heard && this.pick(job.tier);
    if (next) {
      // Whole: how much of it the live tier can afford shows when it is its turn.
      const all = Math.min(next.t0 + within(this.fed()) + SEAM, this.end);
      const w = { ...next, t1: this.deps.live ? next.t1 : all };
      const stop = new AbortController();
      const read = (this.audio as AudioWorker).read(w.t0, w.t1, stop.signal);
      // Not where a viewer waits for this one. And where this worker cannot until it is written,
      // another may be free before.
      const waits = job.t0 <= this.media.currentTime;
      const sound = interrupts() && !waits ? this.hear(worker, read) : null;
      for (const p of [read, sound]) p?.catch(() => {});
      this.ahead[job.tier] = { ...w, read, sound, stop };
    }
    return taken;
  }

  private async work(worker: AsrWorker, job: Job): Promise<void> {
    const { tier, t0, t1, heard } = job;
    try {
      if (!heard) {
        // What the small model has there is a line that is said before or after.
        if (tier === 'quality') this.store.replace(t0, t1, [], tier, true);
        this.mark(tier, t0, t1);
        return;
      }
      const len = lengthOf(heard);
      const speech = speechIn(heard);
      const told = job.lang ?? this.around([t0, t1]);
      const english = tier === 'quality' && this.bigger === this.models.english;
      const whole = tier === 'quality' && !job.half;
      const heardHere = this.tongues.some(([t, lang]) => lang === told && t >= t0 && t < t1);
      if (english && told !== 'en' && heardHere) {
        // The small model has been here, and it is another language.
        this.mark(tier, t0, t1, true);
        if (whole) this.weigh([t0, t1], true, told);
        return;
      }
      const opts = optionsFor(heard, told, this.cfg.task === 'translate');
      // Beside another one it takes longer than it would alone.
      const two = this.turns && tier === 'live' && this.pool.some((w) => w.up);
      const write = (language: string) =>
        worker.transcribe(heard.pcm, heard.at, t1, { ...opts, language }, job.drop.signal);
      let r = await write(told === 'auto' ? 'en' : told);
      if (told === 'auto' && !this.stopped) r = await englishFirst(r, speech, this.clear, write);
      if (tier === this.front && !two) {
        const rate = r.ms / len / (tier === 'live' ? 1 : this.times());
        this.rate = this.rate ? 0.7 * this.rate + 0.3 * rate : rate;
      }
      if (this.stopped || job.track !== this.track) return;
      const { cues, end, lost } = linesFrom(r, heard, t1, tier);
      const [lang, times] = r.likely ?? [r.lang, 1];
      const odds = trust(lang, times);
      const auto = this.cfg.language === 'auto';
      const free = auto && !job.lang && !r.early;
      if (free && this.other(tier, [t0, end], lang, odds, speech))
        return await this.work(worker, { ...job, lang });
      // Lost for that long it is another language, or a song, in the halves as well. The window
      // that this ends in is left to the small one.
      const again = !english || this.doubt < LIVE.size;
      if (again && (lost || !cues.length) && divides(heard)) {
        if (whole) this.weigh([t0, end], lost, lang);
        for (const half of halves(job))
          if (!worker.dead) await this.work(worker, { ...half, lang: told, half: true });
        return;
      }
      // Whisper names a language for music too: Kingsman's opening came back Japanese,
      // twice, as lines the junk filter dropped. Take a language once two windows that
      // gave lines agree on it, and another one once more of them do. The English model
      // knows one alone: in doubt it says nothing about that.
      const known = auto && r.lang && r.lang !== 'auto';
      if (known && cues.length > 0 && !(english && this.doubt)) {
        this.tongues = this.tongues.filter(([t]) => t < t0 || t >= end);
        this.tongues.push([(t0 + end) / 2, r.lang]);
        for (const l of new Set(this.tongues.map(([, x]) => x)))
          if (this.written(l) > Math.max(1, this.written(this.language))) this.language = l;
      }
      // A window the bigger model got lost in is left to the small one.
      if (!lost)
        this.store.replace(t0, end, tier === 'live' ? [...cues, ...this.onward(end)] : cues, tier);
      if (r.early) {
        // The last words came in while it was written.
        if (worker.up) return;
        this.rough.push([t0, end]);
      }
      this.mark(tier, t0, end, lost);
      if (whole) this.weigh([t0, end], lost, lang);
    } finally {
      this.inflight = this.inflight.filter((x) => x !== job);
    }
  }

  /**
   * Whether the bigger model is still the right one. The English one is not sure of what is
   * said in another language, or sung. Where that outweighs the rest the one for all languages
   * takes over, and hears again all from there on: the other is sure of some of it, and wrong.
   * That one makes way in turn where the film goes on in English. Not when the other was lost
   * again at once the last time, and not where that would have to be downloaded once more.
   */
  private weigh([t0, t1]: Span, lost: boolean, lang: string): void {
    const { english, quality } = this.models;
    if (!english || !quality) return;
    const itself = this.bigger === english;
    const len = t1 - t0;
    this.doubt = Math.max(0, this.doubt + ((itself ? lost : lang === 'en') ? len : -len));
    if (itself) this.doubted.push([t0, t1]);
    if (itself && !lost) this.sure += len;
    // The one before is among the last of as many as there are workers.
    if (!this.doubt) this.doubted.splice(0, this.doubted.length - this.pool.length);
    const beside = itself && this.turns;
    const quick = !beside || this.able || this.alone(quality);
    const slow = !quick && !this.beside;
    // Until then the small one does what this one is lost in, for a viewer may be near, and what
    // that one sees next. It stays where it would have to be downloaded again.
    const t = this.media.currentTime;
    const next: Span = [t, Math.min(t + POOL_LEAD, this.end)];
    const heard = [...this.qualityCovered.spans, next, ...(lost ? [[t0, t1] as Span] : [])];
    const caughtUp = heard.every(([a, b]) => finished(this.covered, b, Math.max(a, t)));
    if (beside && !this.gone && !caughtUp && this.doubt >= LIVE.size) this.takeBack();
    if (beside && !this.doubt && caughtUp && this.live?.stored) this.handOver();
    if (this.doubt < (itself && !slow ? DOUBT : GOES_ON)) return;
    const kept = this.pool.some((w) => w.stored);
    if (!itself && (this.swaps > 1 || !kept)) return;
    // The other one has not been here before.
    if (!this.swaps && !this.worth(this.doubted.reduce((n, [a, b]) => n + b - a, 0))) return;
    this.swaps = itself && this.sure > GOES_ON ? 1 : this.swaps + 1;
    this.sure = 0;
    this.doubt = 0;
    this.able = quick;
    if (itself && !kept) this.models.english = null;
    this.left = this.doubted.splice(0);
    for (const [a, b] of this.left) {
      this.qualityCovered.remove(a, b);
      // Where it is for the small one now, whose lines do not replace those.
      if (!slow || !this.store.has(a, b, 'quality')) continue;
      this.covered.remove(a, b);
      this.store.replace(a, b, [], 'quality');
    }
    for (const w of this.pool.splice(0)) w.terminate();
    if (!this.gone) this.takeBack();
    this.bigger = itself ? quality : english;
    this.wake();
  }

  /** One worker of a tier, window after window until the file is covered. */
  private async loop(tier: Tier, next: () => AsrWorker): Promise<void> {
    let failed = 0;
    while (!this.stopped && !this.complete()) {
      const worker = next();
      const { audio } = this;
      if (worker.dead) {
        if (tier === 'quality') return;
        // The bigger model has its place. It may have to take that back.
        await this.sleep(400);
        continue;
      }
      try {
        // Its window is picked when it can start on it: the viewer moves while it loads.
        if (tier === 'quality') await worker.ready;
        const job = this.paused ? null : await this.cut(tier, worker);
        if (job) await this.work(worker, job);
        else {
          // What the bigger model got lost in is left, once every worker is through.
          const all = Number.POSITIVE_INFINITY;
          const idle = !this.paused && !this.inflight.some((x) => x.tier === tier);
          const over = tier === 'quality' && idle && !this.pick(tier, undefined, all);
          if (over && !this.complete()) this.takeBack();
          await this.sleep(400);
        }
        failed = 0;
      } catch (err) {
        let e = err as SubbotError;
        // Stopped by a seek, with another worker in its place or not, or by the end of the run.
        if (this.stopped || worker.dead || this.audio !== audio || e.code === 'aborted') continue;
        if (!failed && e.code === 'audio_unreadable') {
          const still = await this.byPlayer(e).catch((x: SubbotError) => x);
          if (!still || this.stopped) continue;
          e = still;
        }
        // Nobody waits for a window that this one fails on.
        this.left = [];
        // Sound may come back, if any of it was heard or written. A bigger model that goes on
        // failing will not, and may be alone.
        const none = !this.covered.spans.length && !this.rate;
        const soon = tier === 'quality' ? e.code !== 'audio_unreadable' : none;
        if (++failed > (soon ? FIRST_TRIES : TRIES)) {
          // No other model hears more of what cannot be read.
          if (tier === this.front && e.code === 'audio_unreadable') return this.fail(e);
          worker.onFail(e);
          failed = 0;
          continue;
        }
        const wait = Math.min(30_000, 500 * 2 ** failed);
        const from = performance.now();
        await this.sleep(wait);
        // A seek tries at once, and that is not one of the tries.
        if (performance.now() - from < wait - 50) failed--;
      }
    }
  }

  private mark(tier: Tier, t0: number, t1: number, lost = false): void {
    if (tier === 'live' || !lost) this.covered.add(t0, t1);
    if (tier === 'quality') this.qualityCovered.add(t0, t1);
    const by = this.done;
    // The audio worker keeps what it read of a stream. What every tier has done is not read
    // again, but for the edge of the window next to it.
    const { live } = this.deps;
    if (live || (this.duration && (tier === 'quality' || !this.models.quality))) {
      const from = live ? Math.max(0, this.media.currentTime - BEHIND) : 0;
      const left = new Intervals();
      for (const [a, b] of by.flatMap((one) => one.gaps(from, this.end))) left.add(a - 1, b + 1);
      this.audio?.trim(left.spans);
      if (live) this.forget(from);
    }
    // A window that was in flight when captions went off is kept, but not reported. Nor is
    // what is done before the first model is all in: what is shown then is the download.
    if (this.paused || ![this.live, ...this.pool].some((w) => w?.up)) return;
    // How far to the complete file: over it once, and again with the larger model.
    if (this.duration) {
      const done = by.reduce((n, one) => n + one.total(), 0) / by.length;
      this.renderer?.status('Transcribing', Math.min(0.99, done / this.duration));
    }
    this.emit({
      state: 'live',
      covered: this.covered.total(),
      heard: by.map(({ spans }) => spans.map(([a, b]) => [a, b])),
      duration: this.duration,
      language: this.language,
    });
  }

  /** What a broadcast sounded like before `t` tells nothing any more, and there is no end to it. */
  private forget(t: number): void {
    this.tongues = this.tongues.filter(([at], i, all) => at >= t || i >= all.length - 3);
    for (const tier of ['live', 'quality'] as const)
      this.sounds[tier] = this.sounds[tier].filter((w) => w.span[1] >= t);
  }

  /**
   * The quality tier, once the live one has a lead, for it shares the network and the cores,
   * and has found out the language, which the model depends on, and how fast this device is.
   * Another soundtrack stops the workers, and may need another model.
   */
  private async poolLoop(): Promise<void> {
    const ahead = () => {
      if (this.front === 'quality') return true;
      // A silent opening is covered before the small model is in, which goes first.
      if (!this.live?.up || !this.hasLead()) return false;
      // So does what the English model gave up. Two are less likely to miss another language there
      // than one, and the bigger one is told what the small one heard.
      if (!this.left.every(([a, b]) => finished(this.covered, b, a))) return false;
      const known = this.rate && this.spoken() !== 'auto';
      return known || !(this.inflight.length || this.pick('live'));
    };
    while (this.models.quality && !this.stopped && !this.complete()) {
      if (!ahead()) {
        await this.sleep(250);
        continue;
      }
      this.bigger ||= (this.spoken() === 'en' && this.models.english) || this.models.quality;
      // Too slow to do it alone, or there is nothing to hear: not worth its download, unless
      // there are cores for both.
      if (this.turns && this.front === 'live' && !this.able && !this.alone(this.bigger)) {
        this.turns = false;
        if (!this.beside) {
          this.models.quality = null;
          return this.wake();
        }
      }
      const loops: Array<Promise<void>> = [];
      while (!this.stopped && !this.complete() && loops.length < this.poolSize) {
        const w: AsrWorker = this.spawnAsr(this.bigger, false, (e) => this.poolLost(w, e));
        this.pool.push(w);
        if (this.turns)
          w.ready.then(
            () => {
              // Not for a later one: the small model may be back by then.
              if (this.pool.some((x) => x !== w && x.up)) return;
              // That stays where there is room for both and it could not come back from this device.
              if (this.beside && !this.live?.stored) this.turns = false;
              else this.handOver();
            },
            () => {},
          );
        loops.push(this.loop('quality', () => w));
        // The next one finds the model on this device, once this one has put it there.
        while (!this.stopped && !w.stored && !w.dead && !this.complete()) await this.sleep(500);
        if (!w.stored || w.dead) break;
      }
      await Promise.all(loops);
    }
  }

  /**
   * A worker with a bigger model is gone. After the last of them that for all languages takes
   * over from the English one, and after that the live tier does the rest.
   */
  private poolLost(w: AsrWorker, e: Error): void {
    w.terminate();
    this.pool = this.pool.filter((x) => x !== w);
    if (this.stopped || this.pool.length) return;
    // The other one is on this device already, or worth its download.
    const other = this.swaps > 0 || this.worth();
    if (this.bigger === this.models.english && other) this.models.english = null;
    else this.models.quality = null;
    this.takeBack();
    console.warn(`SubBot goes on without ${this.bigger}:`, e.message);
    this.bigger = '';
    this.wake();
  }

  async run(): Promise<{ text: string; format: 'vtt'; identified?: Identified }> {
    if (this.signal?.aborted) throw new SubbotError('transcription was cancelled', 'aborted');
    const over = running();
    const onAbort = () => this.fail(new SubbotError('transcription was cancelled', 'aborted'));
    this.signal?.addEventListener('abort', onAbort, { once: true });
    const source = sourceOf(this.media, this.req.player);
    const onSource = () => {
      if (sourceOf(this.media, this.req.player) !== source)
        this.fail(new SubbotError('the video changed', 'aborted'));
    };
    this.media.addEventListener('loadstart', onSource);
    try {
      this.renderer?.status('Starting');
      // The model download and the audio open overlap; whichever is slower sets the
      // first cue.
      this.live = this.adoptWarm() ?? this.spawnAsr(this.models.live, true);
      this.media.addEventListener('seeking', this.onSeek);
      await this.openAudio();
      this.throwIfFailed();
      this.looking = setInterval(() => void this.look(), LOOK_MS);
      this.whenUp(this.live);
      await Promise.all([this.loop('live', () => this.live as AsrWorker), this.poolLoop()]);
      // A short file can be covered while its lookup is still out; the answer decides.
      while (this.lookup && !this.swapped) await this.lookup;
      this.verify(true);
      if (this.swapped) return this.finishSwap(this.swapped, source);
      this.throwIfFailed();
      if (!this.complete())
        throw new SubbotError('the audio could not all be read', 'audio_unreadable');

      const text = cuesToVtt(held(this.store.cues));
      this.emit({ state: 'complete', cues: this.store.cues.length });
      this.finish('Ready', source);
      return { text, format: 'vtt' };
    } catch (e) {
      const err =
        this.failure ?? (e instanceof Error ? e : new SubbotError(String(e), 'worker_failed'));
      clearInterval(this.looking);
      this.renderer?.dispose();
      this.emit({ state: 'error', error: err });
      throw err;
    } finally {
      this.signal?.removeEventListener('abort', onAbort);
      this.media.removeEventListener('loadstart', onSource);
      this.stop();
      over();
    }
  }

  private throwIfFailed(): void {
    if (this.failure) throw this.failure;
    if (this.stopped) throw new SubbotError('transcription was cancelled', 'aborted');
  }

  /** Milliseconds from the call to the first cue on screen, for the bench. */
  get timeToFirstCue(): number | null {
    return this.firstCueAt;
  }
}

/**
 * Get the live worker ready before the row is selected: engine compiled, model in
 * memory when this device already has it. Never downloads a model. `onState` hears
 * `warm` once it is as ready as it can get, with `model` saying whether the model is
 * in.
 */
export async function warmTranscription(cfg: ResolvedTranscribe, deps: RunDeps): Promise<void> {
  const c = cfg as unknown as Config;
  const spawn = deps.spawn ?? spawnFrom(deps.workerUrl);
  const model = await warmUp(spawn, assetsFor(tiersFor(c).live, c.models, deps));
  if (model === null) return;
  try {
    c.onState?.({ state: 'warm', model });
  } catch {
    // A listener's bug is not the warm-up's.
  }
}
