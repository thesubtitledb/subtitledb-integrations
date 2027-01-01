/**
 * AI subtitles: SubBot, run on this video from inside the extension. Injected into one
 * frame, on the first press of Start, after content.js.
 *
 * The run is the same one the site and the CDN loader use (a core session with the
 * synthetic candidate), with two differences that only an extension can make:
 *
 * - The workers run in a hidden extension frame (worker.html), not in the page; in Firefox in
 *   the background page (carry.ts). Their
 *   fetches carry the extension's host access, so a video served without CORS headers
 *   can still be read, and the models are cached once for every site.
 * - The page cannot use those workers. Each spawn carries a token handed to the frame
 *   through the extension's own messaging, which page scripts have no access to.
 */
import { runSync } from '@subtitledb/autosync';
import { spoken } from '@subtitledb/autosync/beside';
import {
  answer,
  type Heard,
  LIMITS,
  linesOf,
  search as searchSync,
} from '@subtitledb/autosync/server';
import {
  CONVERTIBLE,
  type Cue,
  type CueTitle,
  createSession,
  type Identified,
  languageFamily,
  localeLanguages,
  parseVtt,
  type SubtitleSession,
  serialize,
  syntheticCandidate,
  type TranscribeQuality,
} from '@subtitledb/core';
import {
  AsrWorker,
  MODEL_BYTES,
  MODELS,
  modelUrl,
  runTranscription,
  type Spawn,
  type SubbotState,
  takeWarm,
  type WorkerLike,
  warmUp,
} from '@subtitledb/subbot';
import type { SourceSpec } from '@subtitledb/subbot/listen';
import { RATE, wordCount } from '@subtitledb/subbot/server';
import { hasFile, unreadable } from './ai-check.js';
// Plain fetch here: these requests leave from the page, where a User-Agent header would
// cost a CORS preflight. The client name still says who made them.
import { API_HOST, CLIENT, FILES_HOST, TARGET } from './api.js';
import { carry } from './carry.js';
import { sortCues } from './cues.js';
import { findBySound, OPENING } from './find.js';
import { asLong, isLive, lengthOf } from './live.js';
import { allowedNear } from './near.js';
import {
  type AiStart,
  type AiStatus,
  ask,
  type FindStart,
  type FoundTitle,
  type LoadRequest,
  lastSaid,
  MODEL_CACHE,
  type Pace,
  type Waits,
} from './shared.js';
import { open, type Played } from './sound.js';
import { byList, byPage, type From, sourceOf } from './source.js';
import { readPlaylists } from './streams.js';
import { stretch } from './stretches.js';
import type { Suggestion } from './titles.js';
import { Translated } from './translated.js';

export interface AiApi {
  /** Puts lines into another language. */
  translator(to: string, at: () => number, changed: () => void): Translated;
  start(req: AiStart): AiStatus;
  /** Names the film by its first lines and puts its subtitle on. */
  find(req: FindStart): AiStatus;
  /** Puts the subtitle on screen in time with the sound. */
  sync(vid: number): AiStatus;
  /** The second subtitle was taken off: what auto sync said of it no longer holds. */
  alone(): void;
  /** Everything ends, and what was written goes. */
  stop(): void;
  /**
   * Something may be started soon on that video: the model is made ready, where it is on this
   * device, and the page's playlist opened.
   */
  warm(vid: number): void;
  /** The same, but the lines written so far stay on the video as a subtitle. */
  finish(): Promise<void>;
  status(): AiStatus;
}

declare global {
  var __tsdbAi: AiApi | undefined;
}

if (!globalThis.__tsdbAi) globalThis.__tsdbAi = create();

const CACHE = MODEL_CACHE;

/** The model is wanted again: it is kept, also when the run ends before the worker did that. */
const keepModel = (model: string) => void ask('tsdb-model', { model }).catch(() => {});
/** What a run needs of a model. Those of the extension are kept for all sites. */
const assets = (model: string | null) => ({
  wasmUrl: chrome.runtime.getURL('subbot.wasm'),
  modelUrl: model && modelUrl(model),
  cacheName: CACHE,
});
/** A film whose first loaded part starts later than this is not named: only openings are known. */
const LATE = 120;
/** It listens for so long, in ms, before the viewer is asked about the title the page has. */
const ASK_AFTER = 15_000;

/**
 * So many seconds ahead of the viewer a plain file is listened to. The player loads it by itself,
 * so that what is read of it is loaded twice, and the picture with it: not for all of a film that
 * may never be watched to its end.
 */
const AHEAD = 60;

/** So much of a film heard is all of it, where a player may never load a second here or there. */
const ALL = 0.95;

/** A page's title without the news or the sign that some sites put before it. */
const titleNow = () => document.title.replace(/^(\(\d+\)|[^\p{L}\p{N}(])+/u, '');

function create(): AiApi {
  let job: { stop(): void; waits?(): Waits } | null = null;
  /** The video that is written for. */
  let writes: number | null = null;
  /** The language it hears there. */
  let tongue = '';
  /** What it wrote so far. */
  let lines: Cue[] = [];
  let session: SubtitleSession | null = null;
  let status: AiStatus = { phase: 'idle' };
  let run = 0;
  /** What naming a film wrote down: AI transcription begins with it. */
  let heard: { vid: number; src: string; lines: Cue[]; language: string } | null = null;

  const warm = () => {
    const kept = () => ask('tsdb-has-model', { model: MODELS.fast.live });
    warmUp(bridge(null), assets(MODELS.fast.live), kept).catch(() => {});
  };

  /** The sound of a video, opened before it is asked for. */
  let early: { src: string; ac: AbortController; got: Promise<Opened | null> } | null = null;
  const dropEarly = () => {
    early?.ac.abort();
    early = null;
  };
  const openEarly = (video: HTMLVideoElement) => {
    const src = sourceNow(video);
    if (early?.src === src || !video.duration || isLive(video)) return;
    // Other kinds of files may have to be read a long way for that, and what a player has is
    // there at once.
    if (hasFile(video) ? !/\.(mp4|m4v)([?#]|$)/i.test(src) : !globalThis.__tsdb?.streams().length)
      return;
    dropEarly();
    const ac = new AbortController();
    const got = openSound(video, ac.signal).catch(() => null);
    early = { src, ac, got };
    const mine = early;
    setTimeout(() => early === mine && dropEarly(), EARLY_MS);
  };
  /** That, if it is of this video and came to something. */
  const takeEarly = async (video: HTMLVideoElement, signal: AbortSignal) => {
    const is = early;
    early = null;
    if (is?.src !== sourceNow(video)) {
      is?.ac.abort();
      return null;
    }
    signal.addEventListener('abort', () => is.ac.abort());
    return is.got;
  };

  const set = (s: AiStatus) => {
    if (s.phase === 'live' && s.language) tongue = s.language;
    const news = s.phase !== status.phase;
    status = s;
    // The label need not wait for its next look.
    if (news) queueMicrotask(() => globalThis.__tsdb?.tell());
  };

  const stop = () => {
    run++;
    session?.dispose();
    session = null;
    job?.stop();
    job = null;
    if (writes !== null) globalThis.__tsdb?.write(writes, [], '');
    writes = null;
    lines = [];
    if (status.phase !== 'idle') set({ phase: 'idle' });
  };

  /** What is written so far is the subtitle now, also where it could not go on. */
  const finish = async (last: AiStatus = { phase: 'idle' }) => {
    const vid = writes;
    const language = tongue;
    const all = lines;
    stop();
    if (vid === null || !all.length) return;
    // It stops whatever ran, so what came of it is said after.
    const kept = globalThis.__tsdb?.keep(vid, all, language);
    const mine = run;
    await kept;
    if (mine === run) set(last);
  };

  const find = async (req: FindStart, video: HTMLVideoElement) => {
    let mine = ++run;
    heard = null;
    /** What it put on, while that is still being checked. */
    let on: Cue[] | null = null;
    /** That is only a file of the film the page names: whether it is in time is not known. */
    let rough = false;
    const page = globalThis.__tsdb?.named(req.vid) ?? null;
    const by = page && {
      imdb: page.seriesImdbId ?? page.imdbId ?? '',
      season: page.season ?? 0,
      episode: page.episode ?? 0,
    };
    const put = async (cues: Cue[], what: Identified, checking: boolean) => {
      heard = null;
      on = cues;
      // Loading it stops whatever runs here, but for this.
      job = null;
      const done = globalThis.__tsdb?.load(asLoad(on, what, req.vid));
      mine = run;
      job = mineNow;
      await done;
      live({ phase: 'identified', title: titleOf(what), checking });
    };
    /** The viewer took another one, or moved it. */
    const theirs = () =>
      globalThis.__tsdb?.cues(req.vid) !== on || globalThis.__tsdb?.scan().loaded?.offsetMs !== 0;
    const byItsId = async () => {
      if (!page || !by) return;
      const language = req.languages[0] || req.spoken || 'en';
      const video_ = { duration: video.duration };
      const got = await ask('tsdb-subtitle', { hint: page, language, video: video_, sure: true });
      if (!got || on || ac.signal.aborted || mine !== run) return;
      rough = true;
      const { imdb: imdb_id, season, episode } = by;
      const is = { imdb_id, season, episode, shift_ms: 0 };
      const file = { sub_id: got.id ?? 0, matched_sub_id: got.id ?? 0, lang: got.language };
      await put(got.cues, { ...is, ...file, name: got.name ?? page.title ?? '' }, true);
    };
    const live = (s: AiStatus) => {
      if (mine === run) set({ ...s, find: true });
    };
    const model = MODELS.fast.live;
    const total = MODEL_BYTES[model] ?? 0;
    live({ phase: 'loading', step: 'engine', loaded: 0, total, quality: 'fast' });
    let coming: { loaded: number; total: number } | null = { loaded: 0, total };
    const ac = new AbortController();
    let sound: Played | null = null;
    const come = (what: 'wasm' | 'model', loaded: number, all: number) => {
      // It is still being stored once it is in.
      if (what !== 'model' || !coming) return;
      coming = { loaded, total: all || total };
      if (on) return;
      if (status.phase === 'hearing') live({ ...status, model: coming });
      else live({ phase: 'loading', step: 'model', ...coming, quality: 'fast' });
    };
    const ready = takeWarm(assets(model));
    const asr = ready ?? new AsrWorker(bridge(video), assets(model), come, () => {});
    if (ready) {
      ready.onProgress = come;
      ready.onFail = () => {};
      ready.load();
    }
    // The page is left while it listens.
    const left = () => keepModel(model);
    addEventListener('pagehide', left);
    const mineNow = {
      waits: () => (sound?.waits() || !video.duration ? stuck(video) : null),
      stop() {
        removeEventListener('pagehide', left);
        clearInterval(watch);
        ac.abort();
        asr.terminate();
        sound?.close();
      },
    };
    job = mineNow;
    /** Of a broadcast no file is known, and it may have looked like a film at first. */
    let endless = false;
    const ends = () => {
      if (mine !== run || on) return;
      endless = true;
      live({ phase: 'unknown' });
      mineNow.stop();
    };
    const watch = setInterval(() => {
      if (isLive(video)) ends();
      else if (status.phase === 'hearing' && !status.offers && 'offers' in askSoon())
        live({ ...status, ...askSoon() });
    }, 500);
    // The model is in, but the file may still be opening.
    asr.ready.then(
      () => {
        coming = null;
        if (on) return;
        if (status.phase === 'hearing') live({ ...status, model: null });
        else if (status.phase === 'loading')
          live({ phase: 'loading', step: 'audio', loaded: 0, total: 0, quality: 'fast' });
      },
      () => {},
    );
    let limit = OPENING;
    let show: CueTitle | null = null;
    /** What the page says it is, and the titles the words fit alike. */
    let fromPage: Suggestion[] = [];
    let close: CueTitle[] = [];
    const since = performance.now();
    const offered = (titles: CueTitle[]): Promise<Suggestion[]> =>
      globalThis.__tsdb?.offers(req.vid, titles).catch(() => []) ?? Promise.resolve([]);
    void offered([]).then((got) => {
      fromPage = got;
    });
    const askSoon = () =>
      !show && fromPage.length && performance.now() - since > ASK_AFTER ? { offers: fromPage } : {};
    let untold: Cue[] | null = null;
    try {
      await hasLength(video, ac.signal);
      limit = Math.min(limit, video.duration);
      const given = byItsId().catch(() => {});
      connect();
      const opened = (await takeEarly(video, ac.signal)) ?? (await openSound(video, ac.signal));
      if (opened.live) return ends();
      sound = opened.sound;
      ac.signal.throwIfAborted();
      const named = await findBySound(sound, asr, {
        spoken: req.spoken,
        languages: req.languages,
        signal: ac.signal,
        page: by,
        onProgress(p) {
          if (!on)
            live({
              phase: 'hearing',
              ...p,
              limit,
              model: coming,
              heard: Math.min(p.heard, limit),
              ...(show ? { show: show.name } : {}),
              ...askSoon(),
            });
        },
        onClose(titles) {
          close = titles;
        },
        onShow(is) {
          show = is;
          if (on || status.phase !== 'hearing') return;
          const { offers: _, ...rest } = status;
          live({ ...rest, show: is.name });
        },
        onHeard(cues, language) {
          if (mine === run && !on)
            heard = { vid: req.vid, src: sourceNow(video), lines: inMs(cues), language };
        },
        async onFound({ text, identified }, checking) {
          ac.signal.throwIfAborted();
          if (on && rough) {
            if (theirs()) return ac.abort();
            const { imdb_id, season, episode, sub_id, shift_ms, lang } = identified;
            const now = globalThis.__tsdb?.scan().loaded;
            const right =
              imdb_id === by?.imdb && season === by.season && episode === by.episode && now;
            // It is that film, of which this is only a file in another language.
            if (right && languageFamily(now.language) !== languageFamily(lang)) return;
            rough = false;
            if (right && now.id === sub_id && Math.abs(shift_ms) < IN_TIME) return;
          }
          await put(sortCues(parseVtt(text)), identified, checking);
        },
        onWrong() {
          // Taken off already, or another one is on: there is nothing more to do here.
          if (globalThis.__tsdb?.cues(req.vid) !== on) return ac.abort();
          on = null;
          globalThis.__tsdb?.clear();
        },
      });
      await given;
      if (mine !== run) return;
      const [first] = sound.has() ?? [];
      // The player has nothing, or little, of the opening: the viewer went on from there.
      const late = first && (first[0] > LATE || video.currentTime > first[1] + LATE);
      if (!named && !on) {
        const offers = show ? [] : await offered(close);
        if (mine !== run || on) return;
        live(
          show
            ? pickOf(show)
            : { phase: 'unknown', late: Boolean(late), ...(offers.length ? { offers } : {}) },
        );
      } else if (status.phase === 'identified') live({ ...status, checking: false });
      untold = rough && on && !theirs() ? on : null;
    } catch (err) {
      // What is on stays, when it cannot be checked any further.
      if (on && status.phase === 'identified') live({ ...status, checking: false });
      else if (!endless) live({ phase: 'error', message: explain(err) });
    } finally {
      clearInterval(watch);
      mineNow.stop();
      left();
      // AI transcription is what is offered then.
      if (mine === run && status.phase === 'unknown') warm();
    }
    // The words did not tell when they are said. Where somebody speaks may.
    if (untold && mine === run) await sync(video, untold);
  };

  /** With what the player was given: the same engine, and never a place that is not there yet. */
  const syncByEar = async (
    video: HTMLVideoElement,
    text: string,
    signal: AbortSignal,
    spawn: Spawn,
    idle: (on: boolean) => void,
    early: (text: string) => void,
  ) => {
    const asr = new AsrWorker(
      spawn,
      assets(null),
      () => {},
      () => {},
    );
    let sound: Played | null = null;
    const stop = () => {
      sound?.close();
      asr.terminate();
    };
    signal.addEventListener('abort', stop);
    const file = { text, format: 'vtt' };
    try {
      const from = await open(video, spawn);
      sound = from;
      signal.throwIfAborted();
      await asr.ears;
      const hear = async (a: number, b: number): Promise<Heard> => {
        const got = await from.read(a, b - a);
        signal.throwIfAborted();
        if (!got) return { from: a, to: a, speech: [] };
        const speech = await asr.listen(got.pcm, got.at);
        return { from: got.at, to: got.at + got.pcm.length / RATE, speech };
      };
      const soon = (p: Awaited<ReturnType<typeof placeOf>>) => {
        const now = answer(file, p, {}, { ...LIMITS, enough: SOON });
        if (now.status === 'moved') early(now.text);
      };
      const found = await syncAsPlayed(video, from, linesOf(file), hear, signal, idle, soon);
      return answer(file, found, {});
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
    }
  };

  const sync = async (video: HTMLVideoElement, cues: Cue[]) => {
    dropEarly();
    const mine = ++run;
    const ac = new AbortController();
    let idle = false;
    job = {
      stop: () => ac.abort(),
      waits: () => (!idle ? null : !video.paused && video.readyState > 2 ? 'watch' : stuck(video)),
    };
    globalThis.__tsdb?.synced(false);
    set({ phase: 'syncing' });
    /** A few lines are said somewhere in every film. */
    const few = (lines: Cue[]) => video.duration > CLIP_S && spoken(lines).length < ENOUGH_LINES;
    try {
      const from = await sourceOf(video, bridge(video), ac.signal);
      const spawn = bridge(video, from);
      const hear = async (lines: Cue[], early: (text: string) => void) => {
        const text = serialize(lines);
        if (few(lines)) return { status: 'unsure' as const, text, error: undefined, ok: false };
        const r = from.asPlayed
          ? await syncByEar(
              video,
              text,
              ac.signal,
              spawn,
              (on) => {
                idle = on;
              },
              early,
            )
          : await runSync(
              { media: video, text, format: 'vtt', config: {}, signal: ac.signal, early },
              { workerUrl: '', wasmUrl: chrome.runtime.getURL('subbot.wasm'), spawn },
            );
        return { ...r, ok: r.status === 'moved' || r.status === 'on-time' };
      };
      let early = false;
      const put = async (text: string) => {
        if (mine === run) await globalThis.__tsdb?.retime(sortCues(parseVtt(text)));
      };
      const r = await hear(cues, (text) => {
        early = true;
        void put(text);
      });
      if (mine !== run) return;
      if (r.ok || early) await put(r.text);
      if (mine !== run) return;
      // The second one goes by the first. Where that cannot be told it is heard for itself.
      const other = globalThis.__tsdb?.untimed() ?? [];
      let both = true;
      if (other.length && r.status !== 'failed') {
        const s = await hear(other, () => {});
        if (mine !== run) return;
        both = s.ok;
        if (both) globalThis.__tsdb?.retimeSecond(other, sortCues(parseVtt(s.text)));
      }
      globalThis.__tsdb?.synced(r.ok && both);
      set({
        phase: 'synced',
        ok: r.ok && both,
        message:
          r.ok && !both
            ? 'sync.second'
            : r.status === 'moved'
              ? 'sync.moved'
              : r.ok
                ? 'sync.already'
                : r.status === 'failed'
                  ? explain(r.error)
                  : 'sync.unsure',
      });
    } catch (err) {
      // Stopped, or it could not be started at all.
      if (mine === run) set({ phase: 'synced', ok: false, message: explain(err) });
    }
  };

  /** SubBot, as the site and the CDN loader run it. */
  const write = async (req: AiStart, video: HTMLVideoElement, before: Cue[] = []) => {
    dropEarly();
    const mine = ++run;
    let pressed = performance.now();
    let firstMs: number | undefined;
    /** When it began to write, and how much of the film it had then. */
    let began: { at: number; covered: number } | null = null;
    let speed = 0;
    const pace = (covered: number): Pace => {
      const now = performance.now();
      began ??= { at: now, covered };
      const secs = (now - began.at) / 1000;
      // A player's own sound comes as fast as it loads, which tells nothing of the device.
      // Nor does one that waits for the viewer.
      if (
        secs > 2 &&
        !from?.asPlayed &&
        (from?.feed || !speed || covered < began.covered + AHEAD / 2)
      )
        speed = (covered - began.covered) / secs;
      return { ...(firstMs ? { firstMs } : {}), ...(speed > 0 ? { speed } : {}) };
    };
    const live = (s: AiStatus) => {
      if (mine === run) set(s.phase === 'live' ? { ...s, ...pace(s.covered) } : s);
    };
    const fail = (err: unknown) => {
      if (mine !== run) return;
      const message = explain(err);
      if (lines.length) void finish({ phase: 'error', message });
      else set({ phase: 'error', message });
    };
    const models = MODELS[req.quality];
    const total = MODEL_BYTES[models.live] ?? 0;
    live({ phase: 'loading', step: 'engine', loaded: 0, total, quality: req.quality });

    const ac = new AbortController();
    if (!video.duration) {
      job = { stop: () => ac.abort(), waits: () => (video.duration ? null : stuck(video)) };
      await hasLength(video, ac.signal).catch(() => {});
      if (mine !== run) return;
      const why = unreadable(video);
      if (why) return fail(new Error('no sound'));
      pressed = performance.now();
    }
    // An ad in the film's own element, or the film anew in another quality.
    const length = lengthOf(video);
    const src = sourceNow(video);
    const title = titleNow();
    const turned = () => {
      if (mine !== run || sourceNow(video) === src) return;
      job?.stop();
      const had = lines;
      session?.dispose();
      session = null;
      run++;
      set({ phase: 'paused' });
      const live = from?.live;
      const back = () => {
        if (live ? !isLive(video) : !asLong(video.duration, length)) return;
        job?.stop();
        // Another episode, as long as the last, or a broadcast whose clock began anew.
        const anew = live && (had.at(-1)?.start ?? 0) > video.currentTime * 1000;
        const same = titleNow() === title && !anew;
        if (!same) {
          lines = [];
          globalThis.__tsdb?.write(req.vid, lines, '');
        }
        void write(req, video, same ? had : []);
      };
      video.addEventListener('durationchange', back);
      // That a broadcast is one shows a little after that.
      const again = live ? setInterval(back, 500) : undefined;
      job = {
        stop() {
          video.removeEventListener('durationchange', back);
          clearInterval(again);
        },
      };
    };
    video.addEventListener('loadstart', turned);
    const over = () => {
      if (mine !== run || !from?.asPlayed || status.phase !== 'live' || !lines.length) return;
      if (from.live || status.covered >= ALL * video.duration) void finish({ phase: 'complete' });
    };
    video.addEventListener('ended', over);
    // It looked like a film, and gets longer and longer.
    const grown = () => {
      if (mine !== run || !from?.asPlayed || from.live || !isLive(video)) return;
      job?.stop();
      session?.dispose();
      session = null;
      void write(req, video, lines);
    };
    video.addEventListener('durationchange', grown);
    job = {
      stop() {
        ac.abort();
        video.removeEventListener('durationchange', grown);
        video.removeEventListener('loadstart', turned);
        video.removeEventListener('ended', over);
      },
    };

    let from: From | undefined;
    try {
      from = await sourceOf(video, bridge(video), ac.signal);
    } catch (err) {
      return fail(err);
    }
    if (mine !== run) return;

    writes = req.vid;
    tongue = req.spoken;
    session = createSession({
      formats: [...CONVERTIBLE],
      convertTo: 'vtt',
      clientName: CLIENT,
      downloadClient: CLIENT,
      removeWatermark: true,
      languages: req.languages.length ? req.languages : localeLanguages(),
      transcribe: {
        when: 'always',
        // It was asked to write. Finding a file is what Auto identify is for.
        identify: false,
        quality: req.quality as TranscribeQuality,
        language: req.spoken || 'auto',
        onState: (s: SubbotState) =>
          s.state === 'error' ? fail(s.error) : live(fromState(s, req.quality)),
      },
      transcriber: (t) =>
        runTranscription(t, {
          workerUrl: chrome.runtime.getURL('subbot-worker.js'),
          wasmUrl: chrome.runtime.getURL('subbot.wasm'),
          spawn: bridge(video, from),
          ...(from?.feed ? {} : { lead: AHEAD }),
          ...(from?.live ? { live: true } : {}),
          draw(cues) {
            if (mine !== run) return;
            if (cues.length) firstMs ??= performance.now() - pressed;
            const now = inMs(cues);
            // Those from before an ad stay until they are written again.
            const old = before.filter((b) => !now.some((c) => c.start < b.end && c.end > b.start));
            lines = old.length ? sortCues([...old, ...now]) : now;
            globalThis.__tsdb?.write(req.vid, lines, tongue);
          },
          cacheName: CACHE,
        }),
      onError: fail,
    });
    session
      .load(syntheticCandidate(req.spoken || 'auto'), { media: video })
      .then((got) => {
        if (mine !== run) return;
        if (!got) {
          if (status.phase !== 'error') fail(null);
          return;
        }
        if (lines.length) return void finish({ phase: 'complete' });
        // It heard all of it: that should not look as if it never ran.
        stop();
        set({ phase: 'error', message: 'ai.none' });
      })
      .catch(fail);
  };

  return {
    translator: (to, at, changed) => new Translated(to, spawnHere(null, null, true), at, changed),
    warm(vid) {
      const video = globalThis.__tsdb?.element(vid);
      if (job || !video || unreadable(video) || globalThis.__tsdb?.cues(vid)?.length) return;
      warm();
      openEarly(video);
    },
    sync(vid) {
      stop();
      const video = globalThis.__tsdb?.element(vid);
      const cues = globalThis.__tsdb?.cues(vid);
      if (video && isLive(video)) set({ phase: 'synced', ok: false, message: 'sync.unsure' });
      else if (video && cues?.length) void sync(video, cues);
      return status;
    },
    alone() {
      if (status.phase !== 'synced' || status.message !== 'sync.second') return;
      globalThis.__tsdb?.synced(true);
      set({ phase: 'synced', ok: true, message: 'sync.moved' });
    },
    find(req) {
      // What was written stays until the film's own subtitle is there.
      if (lines.length && writes === req.vid) void finish();
      else stop();
      const video = globalThis.__tsdb?.element(req.vid);
      if (video && isLive(video)) set({ phase: 'unknown', find: true });
      else if (video) void find(req, video);
      else set({ phase: 'error', message: 'res.gone', find: true });
      return status;
    },
    start(req) {
      stop();
      const video = globalThis.__tsdb?.element(req.vid);
      if (!video) {
        set({ phase: 'error', message: 'res.gone' });
        return status;
      }
      const why = unreadable(video);
      if (why) {
        set({ phase: 'error', message: why });
        return status;
      }
      globalThis.__tsdb?.clear();
      const had = heard;
      heard = null;
      if (
        had?.vid === req.vid &&
        had.src === sourceNow(video) &&
        (!req.spoken || req.spoken === had.language)
      ) {
        writes = req.vid;
        lines = had.lines;
        tongue = had.language;
        globalThis.__tsdb?.write(req.vid, lines, tongue);
      }
      void write(req, video, lines);
      return status;
    },
    stop,
    finish,
    status() {
      if (status.phase === 'live') {
        const said = lines.map((c) => ({ start: c.start / 1000, text: c.text }));
        return { ...status, words: wordCount(said), said: lastSaid(said) };
      }
      if (/^(loading|hearing|syncing)$/.test(status.phase))
        return { ...status, waits: job?.waits?.() ?? null };
      return { ...status };
    },
  };
}

/** SubBot counts in seconds, the video's lines in milliseconds. */
const inMs = (cues: readonly { start: number; end: number; text: string }[]): Cue[] =>
  cues.map((c) => ({
    start: Math.round(c.start * 1000),
    end: Math.round(c.end * 1000),
    text: c.text,
  }));

type Opened = { live: true } | { live: false; sound: Played };

/** So long the sound stays open for a press that may not come, in ms. */
const EARLY_MS = 60_000;

async function openSound(video: HTMLVideoElement, signal: AbortSignal): Promise<Opened> {
  const from = await sourceOf(video, bridge(video), signal);
  if (from.live) return { live: true };
  const sound = await open(video, bridge(video, from));
  signal.addEventListener('abort', () => sound.close());
  return { live: false, sound };
}

/** The first lookup, and the file it names, find a connection there. */
const connect = () => {
  for (const host of [API_HOST, FILES_HOST])
    fetch(`https://${host}/livez`, { credentials: 'omit' }).catch(() => {});
};

/** The show is known, and the viewer picks the episode. */
const pickOf = ({ name, imdb }: CueTitle): AiStatus => ({
  phase: 'identified',
  title: { name, hint: { title: name, seriesImdbId: imdb } },
  pick: true,
});

function titleOf(i: Identified): FoundTitle {
  const inShow = Boolean(i.season || i.episode);
  const name = i.name ?? '';
  return {
    name,
    hint: {
      ...(name ? { title: name } : {}),
      ...(inShow ? { season: i.season, episode: i.episode } : {}),
      [inShow || i.show ? 'seriesImdbId' : 'imdbId']: i.imdb_id,
    },
  };
}

/** The subtitle of a film that was recognised, as if it was picked. */
function asLoad(cues: Cue[], i: Identified, vid: number): LoadRequest {
  const at = i.season || i.episode ? `S${i.season} E${i.episode}` : '';
  return {
    vid,
    cues,
    label: [i.name || i.imdb_id, at].join(' ').trim(),
    language: i.lang,
    id: i.sub_id,
    hint: titleOf(i).hint,
  };
}

/** So near, in milliseconds, a file is in time. */
const IN_TIME = 300;

/** Why nothing more is loaded. */
const stuck = (video: HTMLVideoElement): Waits => (video.paused ? 'play' : 'load');

/** A player may load nothing before it is played: there is nothing to hear until then. */
const hasLength = (video: HTMLVideoElement, signal: AbortSignal) =>
  new Promise<void>((done, fail) => {
    const look = () => {
      if (!signal.aborted && !video.duration) return;
      video.removeEventListener('durationchange', look);
      signal.removeEventListener('abort', look);
      if (signal.aborted) fail(signal.reason);
      else done();
    };
    video.addEventListener('durationchange', look);
    signal.addEventListener('abort', look);
    look();
  });

/** The most of a film that is listened to for auto sync as it plays, in stretches. */
const MOST = 24;
/** Before so many of them nothing is sure. */
const LEAST = 3;
/**
 * As sure as this, and the lines are moved while it goes on listening: it may be a minute or two
 * until it is sure, as only what is played can be heard. Of 272 tries 4 were wrong by then.
 */
const SOON = 0.9;
/** A video longer than this, in seconds, is not put in time by fewer lines than these. */
const CLIP_S = 300;
const ENOUGH_LINES = 12;

/**
 * Auto sync where only what the player was given is there: those parts of it with the most lines,
 * and more as it comes.
 */
async function syncAsPlayed(
  video: HTMLVideoElement,
  sound: Played,
  lines: ReturnType<typeof linesOf>,
  hear: (a: number, b: number) => Promise<Heard>,
  signal: AbortSignal,
  idle: (on: boolean) => void,
  soon: (p: Awaited<ReturnType<typeof placeOf>>) => void,
) {
  const known: Heard[] = [];
  let now: Awaited<ReturnType<typeof placeOf>> | null = null;
  for (;;) {
    signal.throwIfAborted();
    const part = stretch(
      lines,
      sound.has() ?? [],
      known.map((h) => [h.from, h.to] as const),
      LIMITS.length,
    );
    idle(!part);
    if (!part) {
      // Sure enough to move it, with nothing more to hear for now.
      if (now && now.sure >= LIMITS.enough) return now;
      await new Promise((ok) => setTimeout(ok, 500));
      continue;
    }
    known.push(await hear(...part));
    if (known.length < LEAST) continue;
    now = await placeOf(lines, video, known);
    if (now.sure >= SOON) soon(now);
    if (now.sure >= LIMITS.sure || now.strange >= LIMITS.sure || known.length >= MOST) return now;
  }
}

/** Where the lines belong by what was heard already, and nothing more. */
const placeOf = (
  lines: ReturnType<typeof linesOf>,
  { duration }: HTMLVideoElement,
  known: Heard[],
) =>
  searchSync(
    lines,
    { known, duration: async () => duration, hear: async (a) => ({ from: a, to: a, speech: [] }) },
    undefined,
    { ...LIMITS, most: 0, closer: 0 },
  );

function fromState(s: SubbotState, quality: AiStart['quality']): AiStatus {
  switch (s.state) {
    case 'warm':
      return { phase: 'loading', step: 'engine', loaded: 0, total: 0, quality };
    case 'loading':
      return { phase: 'loading', step: s.step, loaded: s.loaded, total: s.total, quality };
    case 'listening':
      return { phase: 'listening' };
    case 'live':
      return {
        phase: 'live',
        covered: s.covered,
        heard: s.heard,
        duration: s.duration,
        language: s.language,
        words: 0,
        said: [],
      };
    case 'paused':
      return { phase: 'paused' };
    case 'complete':
      return { phase: 'complete' };
    // Said once its subtitle is on the video: putOn().
    case 'identified':
      return { phase: 'listening' };
    case 'error':
      return { phase: 'error', message: explain(s.error) };
  }
}

const sourceNow = (v: HTMLVideoElement) => v.currentSrc || v.src;

/** A message key. What exactly went wrong is for the console. */
function explain(err: unknown): string {
  console.warn('SubtitleDB:', err);
  const { code, name, message } = (err ?? {}) as { code?: string; name?: string; message?: string };
  if (code === 'model_download') return 'ai.err.model';
  const unreadable =
    /^(no_source|audio_unreadable|unsupported_container|unsupported_codec|no_audio_track|no_webcodecs)$/;
  if (unreadable.test(code ?? '') || name === 'SecurityError' || name === 'NotSupportedError')
    return 'ai.err.sound';
  if (message === 'no tap') return 'res.gone';
  return message === 'no sound' ? 'ai.err.sound' : 'ai.err';
}

/**
 * Workers in the hidden extension frame, posing as local ones. Each WorkerLike is one
 * MessageChannel to the frame; the frame starts a real worker per channel and pipes it.
 */
let host: Promise<{ win: Window; token: string }> | null = null;

function frameHost(): Promise<{ win: Window; token: string }> {
  host ??= new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.src = chrome.runtime.getURL('worker.html');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'display:none!important';
    const timer = setTimeout(
      () => reject(new Error('the SubBot worker frame did not load')),
      20_000,
    );
    frame.addEventListener('load', async () => {
      try {
        // Not randomUUID(), which a page without https does not have.
        const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
        const ok = await chrome.runtime.sendMessage({ type: 'tsdb-token', token });
        if (ok !== true) throw new Error('the SubBot worker frame did not answer');
        clearTimeout(timer);
        resolve({ win: frame.contentWindow as Window, token });
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
    (document.body ?? document.documentElement).append(frame);
  });
  host.catch(() => {
    host = null;
  });
  return host;
}

/**
 * `from`: where the sound is to be read from, instead of the video's own address. Without a video it
 * reads nothing in the viewer's own network.
 */
function bridge(video: HTMLVideoElement | null, from: From | null = null): Spawn {
  const make = spawnHere(video, from);
  if (!from) return make;
  return () => {
    // Which kind of worker it is to be shows by its first message.
    let w: WorkerLike | null = null;
    const on: WorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(m, transfer) {
        if (!w) {
          const { role, source } = m as { role?: string; source?: SourceSpec };
          const sound = role === 'audio' && !source?.sound;
          w = (sound && from.open?.()) || (role === 'audio' ? byPage(make()) : make());
          w.onmessage = (e) => on.onmessage?.(e);
          w.onerror = (e) => on.onerror?.(e);
        }
        w.postMessage(m, transfer);
      },
      terminate: () => w?.terminate(),
    };
    return on;
  };
}

function spawnHere(video: HTMLVideoElement | null, from: From | null, translates = false): Spawn {
  const feed = from?.feed;
  const origin = new URL(chrome.runtime.getURL('')).origin;
  return () => {
    const ch = new MessageChannel();
    const w: WorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(m, transfer = []) {
        const send = (x: unknown, t: Transferable[]) =>
          ch.port1.postMessage({ k: 'm', m: x, t }, t);
        const init = m as { type?: string; role?: string; source?: SourceSpec };
        if (!feed || init.type !== 'init' || init.role !== 'audio') return send(m, transfer);
        // Nothing else is posted until it is open.
        feed().then(
          (source) =>
            send(
              { ...init, ask: byList(source), source: { ...source, sound: init.source?.sound } },
              source.kind === 'fed' ? [source.port] : [],
            ),
          (err) => w.onerror?.({ message: String(err?.message ?? err) }),
        );
      },
      terminate() {
        ch.port1.postMessage({ k: 't' });
        ch.port1.close();
      },
    };
    ch.port1.onmessage = (e) => {
      const d = e.data as { k: string; m?: unknown; message?: string };
      if (d.k === 'm') w.onmessage?.({ data: d.m });
      else if (d.k === 'e') w.onerror?.({ message: d.message });
    };
    const start = async () => ({
      near: video ? await allowedNear(self.origin, video, readPlaylists()) : '',
      translates,
    });
    (TARGET === 'firefox'
      ? start().then((s) => carry(s, ch.port2))
      : frameHost().then(async ({ win, token }) =>
          win.postMessage({ tsdb: 'spawn', token, ...(await start()) }, origin, [ch.port2]),
        )
    ).catch((err) => w.onerror?.({ message: String(err?.message ?? err) }));
    return w;
  };
}
