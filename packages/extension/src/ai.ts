/**
 * AI subtitles: SubBot, run on this video from inside the extension. Injected into one
 * frame, on the first press of Start, after content.js.
 *
 * The run is the same one the site and the CDN loader use (a core session with the
 * synthetic candidate), with two differences that only an extension can make:
 *
 * - The workers run in a hidden extension frame (worker.html), not in the page. Their
 *   fetches carry the extension's host access, so a video served without CORS headers
 *   can still be read, and the models are cached once for every site.
 * - The page cannot use those workers. Each spawn carries a token handed to the frame
 *   through the extension's own messaging, which page scripts have no access to.
 */
import { runSync } from '@subtitledb/autosync';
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
  createSession,
  type IdentifiedText,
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
  type WorkerLike,
} from '@subtitledb/subbot';
import { RATE, wordCount } from '@subtitledb/subbot/server';
import { unreadable } from './ai-check.js';
// Plain fetch here: these requests leave from the page, where a User-Agent header would
// cost a CORS preflight. The client name still says who made them.
import { CLIENT } from './api.js';
import { canCapture } from './capture.js';
import { sortCues } from './cues.js';
import { findBySound, OPENING } from './find.js';
import type { AiStart, AiStatus, FindStart, FoundTitle, Written } from './shared.js';
import { fromFile, fromPlayer, type Sound } from './sound.js';
import { STRETCH, stretches } from './stretches.js';

export interface AiApi {
  start(req: AiStart): AiStatus;
  /** Names the film by its first lines and puts its subtitle on. */
  find(req: FindStart): AiStatus;
  /** Puts the subtitle on screen in time with the sound. */
  sync(vid: number): AiStatus;
  stop(): void;
  status(): AiStatus;
}

declare global {
  var __tsdbAi: AiApi | undefined;
}

if (!globalThis.__tsdbAi) globalThis.__tsdbAi = create();

const CACHE = 'tsdb-subbot';
/** Further in than this, a player is sent back to the start to be listened to. */
const NEAR_START = 30;

function create(): AiApi {
  let job: { stop(): void; video: HTMLVideoElement | null } | null = null;
  let session: SubtitleSession | null = null;
  let status: AiStatus = { phase: 'idle' };
  let run = 0;

  const set = (s: AiStatus) => {
    status = s;
  };

  const stop = () => {
    run++;
    session?.dispose();
    session = null;
    job?.stop();
    job = null;
    for (const t of Array.from(document.querySelectorAll('video'))) {
      for (const track of Array.from(t.textTracks)) {
        if (track.label.startsWith(LABEL)) track.mode = 'disabled';
      }
    }
    if (status.phase !== 'idle') set({ phase: 'idle' });
  };

  const find = async (req: FindStart, video: HTMLVideoElement) => {
    const mine = ++run;
    const live = (s: AiStatus) => {
      if (mine === run) set({ ...s, find: true });
    };
    const model = MODELS.fast.live;
    const total = MODEL_BYTES[model] ?? 0;
    live({ phase: 'loading', step: 'engine', loaded: 0, total, quality: 'fast' });
    let coming: { loaded: number; total: number } | null = { loaded: 0, total };
    const ac = new AbortController();
    let sound: Sound | null = null;
    const asr = new AsrWorker(
      bridge(),
      {
        wasmUrl: chrome.runtime.getURL('subbot.wasm'),
        modelUrl: modelUrl(model),
        cacheName: CACHE,
      },
      (what, loaded, all) => {
        // It is still being stored once it is in.
        if (what !== 'model' || !coming) return;
        coming = { loaded, total: all || total };
        if (status.phase === 'hearing') live({ ...status, model: coming });
        else live({ phase: 'loading', step: 'model', ...coming, quality: 'fast' });
      },
      () => {},
    );
    const mineNow = {
      video: null as HTMLVideoElement | null,
      stop() {
        ac.abort();
        asr.terminate();
        sound?.close();
      },
    };
    job = mineNow;
    // The model is in, but the file may still be opening.
    asr.ready.then(
      () => {
        coming = null;
        if (status.phase === 'hearing') live({ ...status, model: null });
        else if (status.phase === 'loading')
          live({ phase: 'loading', step: 'audio', loaded: 0, total: 0, quality: 'fast' });
      },
      () => {},
    );
    const limit = Math.min(OPENING, video.duration || OPENING);
    const hear = (from: Sound) => {
      sound = from;
      return findBySound(from, asr, {
        spoken: req.spoken,
        languages: req.languages,
        signal: ac.signal,
        onProgress: (p) =>
          live({ phase: 'hearing', ...p, limit, model: coming, heard: Math.min(p.heard, limit) }),
      });
    };
    try {
      const got = await listenTo(video, ac.signal, hear, () => {
        mineNow.video = video;
        return playUnder(video, req.vid, true);
      });
      if (mine !== run) return;
      if (got) await putOn(got, req, true);
      else live({ phase: 'unknown' });
    } catch (err) {
      live({ phase: 'error', message: explain(err) });
    } finally {
      mineNow.stop();
    }
  };

  /** Puts the subtitle of a film that was recognised on the video, as if it was picked. */
  const putOn = async (
    { text, identified: i }: IdentifiedText,
    req: { vid: number },
    byFind: boolean,
  ) => {
    const inShow = Boolean(i.season || i.episode);
    const at = inShow ? { season: i.season, episode: i.episode } : {};
    const name = i.name ?? '';
    const title: FoundTitle = {
      name,
      hint: {
        ...(name ? { title: name } : {}),
        ...at,
        [inShow ? 'seriesImdbId' : 'imdbId']: i.imdb_id,
      },
    };
    // This stops whatever ran here, so what came of it is said after.
    await globalThis.__tsdb?.load({
      vid: req.vid,
      cues: sortCues(parseVtt(text)),
      label: [name || i.imdb_id, inShow ? `S${i.season} E${i.episode}` : ''].join(' ').trim(),
      language: i.lang,
      id: i.sub_id,
      hint: title.hint,
    });
    set({ phase: 'identified', title, find: byFind });
  };

  /** Of a video that is no file: the same engine, with the sound there is. */
  const syncByEar = async (
    video: HTMLVideoElement,
    vid: number,
    text: string,
    signal: AbortSignal,
    early: (text: string) => void,
  ) => {
    const asr = new AsrWorker(
      bridge(),
      { wasmUrl: chrome.runtime.getURL('subbot.wasm'), modelUrl: null, cacheName: CACHE },
      () => {},
      () => {},
    );
    let sound: Sound | null = null;
    const stop = () => {
      sound?.close();
      asr.terminate();
    };
    signal.addEventListener('abort', stop);
    const file = { text, format: 'vtt' };
    try {
      await asr.ears;
      const lines = linesOf(file);
      const duration = async () => video.duration;
      const search = (from: Sound) => {
        sound = from;
        const hear = async (a: number, b: number): Promise<Heard> => {
          const got = await from.read(a, b - a);
          signal.throwIfAborted();
          if (!got) return { from: a, to: a, speech: [] };
          const speech = await asr.listen(got.pcm, got.at);
          return { from: got.at, to: got.at + got.pcm.length / RATE, speech };
        };
        if (from.seek) return syncNear(video, from, lines, hear);
        return searchSync(lines, { duration, hear }, (p) => {
          const now = answer(file, p, {});
          if (now.status === 'moved') early(now.text);
        });
      };
      const under = () => playUnder(video, vid, false);
      return answer(file, await listenTo(video, signal, search, under, SYNC), {});
    } finally {
      signal.removeEventListener('abort', stop);
      stop();
    }
  };

  const sync = async (video: HTMLVideoElement, vid: number, cues: Cue[]) => {
    const mine = ++run;
    const ac = new AbortController();
    job = { video: null, stop: () => ac.abort() };
    set({ phase: 'syncing' });
    let early = false;
    const put = (text: string) => {
      if (mine === run) globalThis.__tsdb?.retime(sortCues(parseVtt(text)));
    };
    const soon = (text: string) => {
      early = true;
      put(text);
    };
    const text = serialize(cues);
    try {
      const r = unreadable(video)
        ? await syncByEar(video, vid, text, ac.signal, soon)
        : await runSync(
            { media: video, text, format: 'vtt', config: {}, signal: ac.signal, early: soon },
            { workerUrl: '', wasmUrl: chrome.runtime.getURL('subbot.wasm'), spawn: bridge() },
          );
      if (mine !== run) return;
      const ok = r.status === 'moved' || r.status === 'on-time';
      if (ok || early) put(r.text);
      set({
        phase: 'synced',
        ok,
        message:
          r.status === 'moved'
            ? 'sync.moved'
            : ok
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

  return {
    sync(vid) {
      stop();
      const video = globalThis.__tsdb?.element(vid);
      const cues = globalThis.__tsdb?.cues(vid);
      if (video && cues?.length) void sync(video, vid, cues);
      return status;
    },
    find(req) {
      stop();
      const video = globalThis.__tsdb?.element(req.vid);
      if (video) void find(req, video);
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

      const mine = ++run;
      const live = (s: AiStatus) => {
        if (mine === run) set(s);
      };
      const models = MODELS[req.quality];
      const total = MODEL_BYTES[models.live] ?? 0;
      live({ phase: 'loading', step: 'engine', loaded: 0, total, quality: req.quality });

      session = createSession({
        formats: [...CONVERTIBLE],
        convertTo: 'vtt',
        clientName: CLIENT,
        downloadClient: CLIENT,
        removeWatermark: true,
        languages: req.languages.length ? req.languages : localeLanguages(),
        transcribe: {
          when: 'always',
          quality: req.quality as TranscribeQuality,
          language: req.spoken || 'auto',
          // The bar on the video says the same.
          status: !globalThis.__tsdb?.barFor(req.vid),
          onState: (s: SubbotState) => live(fromState(s, req.quality)),
        },
        transcriber: (t) =>
          runTranscription(t, {
            workerUrl: chrome.runtime.getURL('subbot-worker.js'),
            wasmUrl: chrome.runtime.getURL('subbot.wasm'),
            spawn: bridge(),
            keepTrack: true,
            cacheName: CACHE,
          }),
        onError: (err) => live({ phase: 'error', message: explain(err) }),
      });
      session
        .load(syntheticCandidate(req.spoken || 'auto'), { media: video })
        .then((got) => {
          if (mine !== run) return;
          if (!got) {
            if (status.phase !== 'error') live({ phase: 'error', message: 'ai.err' });
            return;
          }
          if (got.identified) {
            void putOn({ ...got, identified: got.identified, format: 'vtt' }, req, false);
          } else live({ phase: 'complete' });
        })
        .catch((err) => live({ phase: 'error', message: explain(err) }));
      return status;
    },
    stop,
    status() {
      if (status.phase === 'live') return { ...status, ...written() };
      const video = job?.video;
      if (status.phase !== 'hearing' || !video) return { ...status };
      // Heard as it plays: as far as it has played.
      const heard = Math.min(status.limit, Math.max(status.heard, video.currentTime));
      return { ...status, heard, paused: video.paused };
    },
  };
}

/** The label SubBot's track carries, as its renderer names it. */
const LABEL = 'AI subtitles';

/** How long a stall may be while a player is listened to for auto sync. */
const PATIENCE_MS = 20_000;

/**
 * Auto sync by a few longer stretches of the film. A player may only have what was watched, and
 * going back and forth in it takes longer than playing on.
 */
async function syncNear(
  video: HTMLVideoElement,
  from: Sound,
  lines: ReturnType<typeof linesOf>,
  hear: (a: number, b: number) => Promise<Heard>,
) {
  const known: Heard[] = [];
  let now = await placeOf(lines, video, known);
  for (const start of stretches(lines, video.currentTime, video.duration)) {
    from.seek?.(start);
    for (let at = start; at < Math.min(start + STRETCH, video.duration) - 1; ) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<never>((_, no) => {
        timer = setTimeout(no, PATIENCE_MS, new Error('the player has stopped'));
      });
      const heard = await Promise.race([hear(at, at + LIMITS.length), late]).finally(() =>
        clearTimeout(timer),
      );
      if (heard.to <= heard.from) break;
      known.push(heard);
      at = heard.to;
      if (known.length % 3) continue;
      now = await placeOf(lines, video, known);
      if (now.sure >= LIMITS.sure || now.strange >= LIMITS.sure) return now;
    }
  }
  return now;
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

/** How fast a player is played for auto sync, which has no use for the words. */
const SYNC = 8;
/** How long the playlists a page has fetched are tried for. */
const STREAMS_MS = 15_000;

/**
 * Has `use` listen to a video: to its file or its playlist, which does not touch the player,
 * and otherwise to the player itself, played fast under a still picture.
 */
async function listenTo<T>(
  video: HTMLVideoElement,
  signal: AbortSignal,
  use: (s: Sound) => Promise<T>,
  under: () => () => Promise<void>,
  speed?: number,
): Promise<T> {
  const playable = canCapture(video);
  try {
    const file = await quietly(video, signal);
    signal.throwIfAborted();
    if (file) return await use(file).finally(() => file.close());
  } catch (err) {
    signal.throwIfAborted();
    if (!playable) throw err;
    console.info('SubtitleDB: listening to the player instead', err);
  }
  if (!playable) throw new Error('no sound');
  const putBack = under();
  let sound: Sound | null = null;
  try {
    sound = fromPlayer(video, speed);
    if (video.paused) await video.play().catch(() => {});
    return await use(sound);
  } finally {
    sound?.close();
    await putBack();
  }
}

async function quietly(video: HTMLVideoElement, signal: AbortSignal): Promise<Sound | null> {
  if (!unreadable(video)) return fromFile(video.currentSrc || video.src, bridge());
  if (video.mediaKeys) return null;
  const until = performance.now() + STREAMS_MS;
  for (const url of globalThis.__tsdb?.streams() ?? []) {
    const left = until - performance.now();
    if (left <= 0) break;
    signal.throwIfAborted();
    const opening = fromFile(url, bridge(), video.duration);
    const late = new Promise<null>((ok) => setTimeout(ok, left, null));
    const got = await Promise.race([opening, late]).catch((err) => {
      console.info('SubtitleDB: not its playlist', err);
      return null;
    });
    if (got) return got;
    opening.then((s) => s.close()).catch(() => {});
  }
  return null;
}

/**
 * Covers a video that is about to be played fast and unheard, from its start or from where it
 * is. What it returns puts it back as it was, and then takes the cover off.
 */
function playUnder(video: HTMLVideoElement, vid: number, start: boolean): () => Promise<void> {
  const { currentTime: at, currentSrc, playbackRate, preservesPitch, muted, paused } = video;
  globalThis.__tsdb?.cover(vid, true);
  if (start && at > NEAR_START) video.currentTime = 0;
  video.preservesPitch = false;
  video.muted = true;
  return async () => {
    video.playbackRate = playbackRate;
    video.preservesPitch = preservesPitch;
    // Another video by now has a place of its own.
    if (video.currentSrc === currentSrc) {
      if (paused) video.pause();
      else if (video.paused) void video.play().catch(() => {});
      video.currentTime = at;
      await new Promise((ok) => {
        video.addEventListener('seeked', ok, { once: true });
        setTimeout(ok, 2000);
      });
    }
    video.muted = muted;
    globalThis.__tsdb?.cover(vid, false);
  };
}

/** What SubBot has put on its track so far. */
function written(): Pick<Written, 'words' | 'line'> {
  for (const v of Array.from(document.querySelectorAll('video'))) {
    const track = Array.from(v.textTracks).find(
      (x) => x.label.startsWith(LABEL) && x.mode !== 'disabled',
    );
    const cues = Array.from(track?.cues ?? [], (c) => ({ text: (c as VTTCue).text }));
    if (cues.length) return { words: wordCount(cues), line: cues.at(-1)?.text ?? '' };
  }
  return { words: 0, line: '' };
}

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
        duration: s.duration,
        language: s.language,
        words: 0,
        line: '',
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

/** A message key. What exactly went wrong is for the console. */
function explain(err: unknown): string {
  console.warn('SubtitleDB:', err);
  const { code, name, message } = (err ?? {}) as { code?: string; name?: string; message?: string };
  if (code === 'model_download') return 'ai.err.model';
  const unreadable =
    /^(no_source|audio_unreadable|unsupported_container|unsupported_codec|no_audio_track|no_webcodecs)$/;
  if (unreadable.test(code ?? '') || name === 'SecurityError' || name === 'NotSupportedError')
    return 'ai.err.sound';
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
        const token = crypto.randomUUID();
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

function bridge(): Spawn {
  const origin = new URL(chrome.runtime.getURL('')).origin;
  return () => {
    const ch = new MessageChannel();
    const w: WorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(m, transfer = []) {
        ch.port1.postMessage({ k: 'm', m, t: transfer }, transfer);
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
    frameHost()
      .then(({ win, token }) => win.postMessage({ tsdb: 'spawn', token }, origin, [ch.port2]))
      .catch((err) => w.onerror?.({ message: String(err?.message ?? err) }));
    return w;
  };
}
