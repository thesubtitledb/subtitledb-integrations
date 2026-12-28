/**
 * In-process stand-ins for the two worker roles, driven by a script of "truth"
 * lines, so the orchestrator can be run under vitest with no WASM and no WebCodecs.
 */
import type {
  AsrOptions,
  FromAsr,
  FromAudio,
  SourceSpec,
  ToAsr,
  ToAudio,
} from '../src/asr/protocol.js';
import { RATE } from '../src/audio/resample.js';
import type { Segment } from '../src/cues.js';
import type { Spawn, WorkerLike } from '../src/workers.js';

/** What one AAC frame lasts, at 48 kHz. */
const FRAME = 1024 / 48000;

/** Whether a worker sees to its messages in the middle of a window. */
const interrupts = () => 'promising' in WebAssembly;

export interface Truth {
  t0: number;
  t1: number;
  text: string;
}

export interface FakeOptions {
  truth: Truth[];
  /** What is said on its other soundtracks, by their names. */
  dubs?: Record<string, Truth[]>;
  /** One of them that cannot be opened. */
  badDub?: string;
  duration: number;
  /** A player feeds it: how many seconds of it there are now. */
  loaded?: () => number;
  /** Milliseconds of fake decode per second of audio, by model name. */
  msPerSec?: Record<string, number>;
  /** Append this to every line from the named model, to tell the tiers apart. */
  suffix?: Record<string, string>;
  /** Fail the audio open with this code. */
  audioError?: string;
  /** Never answer the audio open, as a source that is still connecting; or only the page's. */
  audioHang?: boolean | 'through the page';
  /** Fail the ASR engine on init with this message, as a CSP that refuses the glue. */
  asrError?: string;
  /** The host answers the player and no worker: the page has to ask it for this URL. */
  guarded?: string;
  /** It lets anybody have the playlist and this many reads, and after that only the player. */
  guardedAfter?: number;
  /** Milliseconds until the model is in, by model name, and until its commonest words are. */
  loadMs?: Record<string, number>;
  earlyMs?: number;
  /** A model that cannot be downloaded, and one that cannot be had a second time. */
  noModel?: string;
  noMore?: string;
  /** A model whose worker is killed while it loads it, as when memory runs out. */
  killed?: string;
  /**
   * Windows of a model that fail, and those it gets lost in: it breaks off with no line done.
   * The English one does in any other language, but where it is wrong and sure of it.
   */
  bad?: (model: string, t0: number, t1: number) => 'fails' | 'lost' | 'sure' | false;
  /** Nothing can be kept on this device. */
  noStore?: boolean;
  /** The file does not say how long it is. */
  untold?: boolean;
  /** What it says when it is opened, where that is not all. */
  listed?: number;
  /** Reads that fail before the first one that works. */
  badReads?: number;
  /** A line that began before the window comes back too: what is left of it. */
  rests?: boolean;
  /** When a line is said to start, by its text: Whisper may have it begin where the last one ended. */
  starts?: Record<string, number>;
  /** Lines the model has room for in one window. */
  room?: number;
  /** Milliseconds a read from this time on takes, and to open the film one from its start. */
  readMs?: (t0: number) => number;
  /** Milliseconds the voice detector takes for a window. */
  listenMs?: number;
  /** English, and Spanish on the other soundtracks, when nothing is said here. */
  lang?: string | ((t0: number) => string);
  /** How many times likelier that is than another one it is told. 30, as for Spanish and English. */
  odds?: (t0: number, model: string) => number;
  /** The language each window in turn comes back in; `lang` after the list. */
  langs?: string[];
}

export interface FakeLog {
  spawned: number;
  terminated: number;
  /** `load` messages: models asked for after the engine, by a worker taken over warm. */
  loads: number;
  /** The models that were loaded, in turn. */
  models: string[];
  /** What the models were given. `done`: and answered, not stopped on the way by a seek. */
  windows: Array<{ model: string; t0: number; t1: number; opts: AsrOptions; done: boolean }>;
  /** What a model on its way was given to listen to: where each window starts. */
  heard: number[];
  /** What the audio workers were told to open. */
  opens: SourceSpec[];
  reads: Array<[number, number]>;
  /** Reads nobody waited for any more. */
  cancelled: number;
  /** What the voice detector was given. */
  listens: Array<[number, number]>;
  /** What the audio worker was told to keep, each time it was. */
  keeps: Array<Array<[number, number]>>;
}

class FakeWorker implements WorkerLike {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  private role: 'asr' | 'audio' | null = null;
  private model = '';
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private dead = false;
  private windows = 0;
  private hears = false;
  private up = false;
  private early = false;
  private byPage = false;
  /** Its soundtrack: none of the others, or which of them. */
  private dub = 0;
  private writing: {
    id: number;
    answer: ReturnType<typeof setTimeout>;
    until: number;
  } | null = null;

  constructor(
    private readonly o: FakeOptions,
    private readonly log: FakeLog,
  ) {}

  /** Messages of one call arrive in order; two timers a millisecond apart may not. */
  private reply(m: FromAsr | FromAudio, delay = 0, ...then: FromAsr[]): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      for (const data of [m, ...then]) {
        if (data.type === 'listening') this.hears = true;
        if (data.type === 'early') this.early = true;
        if (data.type === 'ready') this.up = true;
        if (!this.dead) this.onmessage?.({ data });
      }
    }, delay);
    this.timers.add(t);
  }

  postMessage(message: unknown): void {
    const m = message as ToAsr | ToAudio;
    if (m.type === 'init') {
      this.role = m.role;
      if (m.role === 'asr') {
        this.model =
          /(?<=ggml-).+(?=\.bin)|parakeet/.exec(m.modelUrl ?? '')?.[0] ?? m.modelUrl ?? '';
        if (this.o.asrError) {
          this.reply({ type: 'progress', what: 'wasm', loaded: 0, total: 1 }, 1);
          this.reply({ type: 'error', message: this.o.asrError }, 2);
          return;
        }
        this.reply({ type: 'progress', what: 'wasm', loaded: 1, total: 1 }, 1);
        if (m.load) this.loadModel();
      } else {
        this.byPage = Boolean(m.ask);
        this.log.opens.push(m.source);
        const { name = '' } = m.source.sound ?? {};
        this.dub = Object.keys(this.o.dubs ?? {}).indexOf(name) + 1;
        if (this.o.audioHang === true || (this.o.audioHang && m.ask)) return;
        const { guarded: url, badDub } = this.o;
        const code = badDub && badDub === name ? 'audio_unreadable' : this.o.audioError;
        if (code) this.reply({ type: 'error', message: 'cannot open', code }, 1);
        else if (!url) this.open();
        else if (m.ask) this.reply({ type: 'fetch', n: 1, url, range: null, what: 'list' }, 1);
        else this.reply({ type: 'error', message: `${url} answered 403` }, 1);
      }
      return;
    }
    if (m.type === 'load') {
      this.log.loads++;
      this.loadModel();
      return;
    }
    if (this.role === 'audio') {
      if (m.type === 'fetched') {
        const said = m.answer && `${this.o.guarded} answered ${m.answer.status}`;
        if (m.answer?.status === 200) this.open();
        else this.reply({ type: 'error', message: said ?? (m as { message: string }).message }, 1);
      } else if (m.type === 'read') {
        const { loaded } = this.o;
        if (loaded && !this.dead) {
          this.reply({ type: 'has', spans: [[0, loaded()]] }, 0);
          if (loaded() < Math.min(m.t1, this.o.duration)) {
            const t = setTimeout(() => this.postMessage(m), 100);
            this.timers.add(t);
            return;
          }
        }
        const t1 = Math.min(m.t1, this.o.duration);
        this.log.reads.push([m.t0, t1]);
        const no = !this.byPage && this.log.reads.length > (this.o.guardedAfter ?? 1e9);
        if (no || this.log.reads.length <= (this.o.badReads ?? 0)) {
          const code = 'audio_unreadable';
          const ms = this.o.readMs?.(m.t0) ?? 1;
          this.reply({ type: 'error', id: m.id, message: 'Failed to fetch', code }, ms);
          return;
        }
        // Sound comes in codec frames, and the last one runs on past what was asked for.
        const end = Math.min(this.o.duration, Math.ceil(t1 / FRAME - 1e-6) * FRAME);
        const pcm = new Int16Array(Math.max(0, Math.round((end - m.t0) * RATE)));
        pcm.fill(1000 + this.dub);
        const { duration } = this.o;
        const ms = this.o.readMs?.(m.t0) ?? 1;
        this.reply({ type: 'pcm', id: m.id, t0: m.t0, pcm, duration }, ms);
      } else if (m.type === 'cancel') this.log.cancelled++;
      else if (m.type === 'trim') this.log.keeps.push(m.keep);
      return;
    }
    if (m.type === 'vad') {
      if (!this.hears) throw new Error('asked to listen before it could');
      const t1 = m.t0 + m.pcm.length / RATE;
      this.log.listens.push([m.t0, t1]);
      // The voice detector hears the lines and nothing else.
      const spans = this.said(m.pcm)
        .filter((l) => l.t1 > m.t0 && l.t0 < t1)
        .map((l): [number, number] => [Math.max(m.t0, l.t0), Math.min(t1, l.t1)]);
      // Where a window cannot be interrupted, whatever comes in waits for its end.
      const left = this.writing && !interrupts() ? this.writing.until - performance.now() : 0;
      const ms = left + (this.o.listenMs ?? 0);
      this.reply({ type: 'spans', id: m.id, spans }, ms);
      return;
    }
    if (m.type === 'hear') this.log.heard.push(m.t0);
    if (m.type === 'transcribe') {
      const early = !this.up;
      if (early && !this.early) throw new Error('asked to transcribe before its model was in');
      const len = m.pcm.length / RATE;
      const t1 = m.t0 + len;
      const window = { model: this.model, t0: m.t0, t1, opts: m.opts, done: false };
      this.log.windows.push(window);
      const heard = m.pcm[0] === 1000 ? 'en' : 'es';
      const { lang: spoken = heard, langs } = this.o;
      const own = langs?.[this.windows++] ?? (typeof spoken === 'string' ? spoken : spoken(m.t0));
      const parakeet = this.model === 'parakeet';
      const bad = this.o.bad?.(this.model, m.t0, t1) || (parakeet && own !== 'en' && 'lost');
      if (bad === 'fails') {
        this.reply({ type: 'error', id: m.id, message: 'memory access out of bounds' }, 1);
        return;
      }
      const ms = len * (this.o.msPerSec?.[this.model] ?? 10);
      if (bad === 'lost') {
        this.reply({ type: 'done', id: m.id, segments: [], lang: 'en', ms, cut: m.t0 }, ms);
        return;
      }
      const { language } = m.opts;
      const lang = parakeet ? 'en' : language === 'auto' ? own : language;
      const suffix = (this.o.suffix?.[this.model] ?? '') + (lang === own ? '' : ` in ${lang}`);
      const said = this.said(m.pcm).flatMap((l) => {
        if (l.t0 >= m.t0 - 0.05) return l.t0 < t1 ? [l] : [];
        // Of a line that began before the window the model hears the rest.
        return this.o.rests && l.t1 > m.t0 + 0.5
          ? [{ ...l, t0: m.t0, text: `rest of ${l.text}` }]
          : [];
      });
      const cut = said[this.o.room ?? said.length]?.t0;
      const segments: Segment[] = said
        .filter((l) => cut === undefined || l.t0 < cut)
        .map((l) => ({
          t0: this.o.starts?.[l.text] ?? l.t0,
          t1: Math.min(l.t1, t1),
          text: l.text + suffix + (early ? ' or so' : ''),
          nsp: 0.1,
          p: 0.9,
        }));
      const likely: [string, number] = [own, this.o.odds?.(m.t0, this.model) ?? 30];
      const more = {
        ...(cut ? { cut } : {}),
        ...(early ? { early } : {}),
        ...(lang === own || parakeet ? {} : { likely }),
      };
      const answer = setTimeout(() => {
        this.writing = null;
        window.done = true;
        this.reply({ type: 'done', id: m.id, segments, lang, ms, ...more });
      }, ms);
      this.timers.add(answer);
      this.writing = { id: m.id, answer, until: performance.now() + ms };
    }
    if (m.type === 'cancel' && this.writing?.id === m.id && interrupts()) {
      clearTimeout(this.writing.answer);
      this.writing = null;
      this.reply({ type: 'error', id: m.id, message: 'nobody waits for it', code: 'aborted' }, 1);
    }
  }

  /** The lines of the soundtrack that this sound is of. */
  private said(pcm: Int16Array): Truth[] {
    return Object.values(this.o.dubs ?? {})[(pcm[0] ?? 0) - 1001] ?? this.o.truth;
  }

  private open(): void {
    this.reply(
      {
        type: 'opened',
        sound: String(this.dub),
        duration: this.o.untold ? 0 : (this.o.listed ?? this.o.duration),
        codec: { kind: 'aac', codec: 'mp4a.40.2', sampleRate: 48000, channels: 2 },
        container: 'mp4',
      },
      this.o.readMs?.(0) ?? 1,
    );
  }

  private loadModel(): void {
    if (this.model === this.o.killed) {
      const t = setTimeout(() => this.onerror?.({ message: 'out of memory' }), 1);
      this.timers.add(t);
      return;
    }
    const again = this.log.models.includes(this.model);
    if (this.model) this.log.models.push(this.model);
    if (this.model === this.o.noModel || (again && this.model === this.o.noMore)) {
      this.reply({ type: 'error', message: 'the model answered 503' }, 1);
      return;
    }
    if (!this.model) {
      this.reply({ type: 'listening' }, 1);
      return;
    }
    this.reply({ type: 'progress', what: 'model', loaded: 10, total: 100 }, 1);
    this.reply({ type: 'progress', what: 'model', loaded: 100, total: 100 }, 2);
    this.reply({ type: 'listening' }, 2);
    if (this.o.earlyMs) this.reply({ type: 'early' }, this.o.earlyMs);
    this.reply({ type: 'ready' }, this.o.loadMs?.[this.model] ?? 3, {
      type: 'stored',
      kept: !this.o.noStore,
    });
  }

  terminate(): void {
    this.dead = true;
    this.log.terminated++;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}

export function fakeSpawn(o: FakeOptions): { spawn: Spawn; log: FakeLog } {
  const log: FakeLog = {
    spawned: 0,
    terminated: 0,
    loads: 0,
    models: [],
    windows: [],
    opens: [],
    reads: [],
    cancelled: 0,
    listens: [],
    heard: [],
    keeps: [],
  };
  const spawn: Spawn = () => {
    log.spawned++;
    return new FakeWorker(o, log);
  };
  return { spawn, log };
}

/** The least of a media element the orchestrator reads. */
export interface FakeTextTrack {
  label: string;
  mode: string;
  cues: unknown[];
  addCue(c: unknown): void;
  removeCue(c: unknown): void;
}

/** What the browser's captions menu does: Off, or one track by its label. */
export interface CaptionsMenu {
  /** Another video in the same element. */
  play(src: string): void;
  pick(label: string | null): void;
}

export function fakeMedia(
  currentTime = 0,
  duration = Number.NaN,
  opts: { controls?: boolean } = {},
): HTMLMediaElement & CaptionsMenu {
  const listeners = new Map<string, Set<() => void>>();
  const changes = new Set<() => void>();
  const tracks: FakeTextTrack[] = [];
  const textTracks = Object.assign(tracks, {
    addEventListener: (_t: string, fn: () => void) => changes.add(fn),
    removeEventListener: (_t: string, fn: () => void) => changes.delete(fn),
  });
  const el = {
    currentSrc: 'https://x.test/a.mp4',
    src: 'https://x.test/a.mp4',
    currentTime,
    duration,
    controls: opts.controls ?? false,
    parentElement: null,
    textTracks,
    querySelectorAll: () => [],
    addTextTrack(_kind: string, label: string) {
      let mode = 'disabled';
      const t: FakeTextTrack = {
        label,
        get mode() {
          return mode;
        },
        set mode(to) {
          if (to !== mode) for (const fn of changes) queueMicrotask(fn);
          mode = to;
        },
        cues: [],
        addCue: (c) => t.cues.push(c),
        removeCue: (c) => t.cues.splice(t.cues.indexOf(c), 1),
      };
      tracks.push(t);
      return t;
    },
    pick(label: string | null) {
      for (const t of tracks) t.mode = t.label === label ? 'showing' : 'disabled';
      for (const fn of changes) fn();
    },
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)?.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    play(src: string) {
      el.currentSrc = src;
      for (const fn of listeners.get('loadstart') ?? []) fn();
    },
    seek(t: number) {
      el.currentTime = t;
      for (const fn of listeners.get('seeking') ?? []) fn();
    },
  };
  return el as unknown as HTMLMediaElement & CaptionsMenu;
}
