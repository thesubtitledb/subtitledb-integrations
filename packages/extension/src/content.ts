/**
 * Injected into every frame of the tab when the popup opens, and only then. It finds
 * the videos, says what is playing, and draws the subtitle the popup hands it. The
 * popup reaches it through scripting.executeScript calling `globalThis.__tsdb`, which
 * lives in the extension's isolated world: the page cannot see or call it.
 *
 * Injecting twice is harmless: the second run finds the first instance and stops.
 */
import { beside, LIMITS, put, spoken } from '@subtitledb/autosync/beside';
import type { Cue } from '@subtitledb/core';
import { unreadable } from './ai-check.js';
import { together } from './cues.js';
import { FILM, findVideos, INSIDE, isFilm, videosOf } from './film.js';
import { fileName } from './fit.js';
import { type Found, pageHint } from './hint.js';
import { languageLabel, t, useMessages } from './i18n.js';
import { watchKeys } from './keys.js';
import { isLive, lengthOf, watchLive } from './live.js';
import { Overlay } from './overlay.js';
import { nameOnly, type SearchActions } from './searchbox.js';
import {
  ask,
  DEFAULT_DUAL,
  DEFAULT_SETTINGS,
  DEFAULT_STYLE,
  type Dual,
  type FrameScan,
  KEY_DUAL,
  KEY_SETTINGS,
  KEY_STYLE,
  type Loaded,
  type LoadRequest,
  readDual,
  readSettings,
  readStyle,
  type SecondRequest,
  type Settings,
  type Setup,
  STYLE_LIMITS,
  type Style,
  type VideoInfo,
} from './shared.js';
import { streams, watchStreams } from './streams.js';

export interface ContentApi {
  scan(): FrameScan;
  /** The popup was opened on this video, or on one of another frame: the bar is offered here. */
  setup(s: Setup | null): void;
  /** There is a film here, and the popup was not opened. False when it is gone already. */
  film(s: Omit<Setup, 'vid'>): boolean;
  /** The playlists the page has fetched. */
  streams(): string[];
  /** The lines on this video, on its own clock. */
  cues(vid: number): Cue[];
  /** The lines on screen, put in time: they are its own clock from here on. */
  retime(cues: Cue[]): void;
  load(req: LoadRequest): Promise<Loaded | null>;
  /** What AI transcription has written so far is drawn. None: it goes. */
  write(vid: number, cues: Cue[], language: string): void;
  /** And now it becomes the subtitle. */
  keep(vid: number, cues: Cue[], language: string): Promise<Loaded | null>;
  /** The bar is wanted again on a video it was closed on. */
  reopen(): void;
  offset(ms: number): Loaded | null;
  hide(hidden: boolean): Loaded | null;
  clear(): void;
  /** Put a second subtitle with the one on screen, timed to it. */
  loadSecond(req: SecondRequest): Promise<Loaded | null>;
  /** How sure it is where these cues belong beside the subtitle on screen, 0 to 1. */
  timing(cues: Cue[]): Promise<number>;
  offsetSecond(ms: number): Loaded | null;
  hideSecond(hidden: boolean): Loaded | null;
  clearSecond(): Loaded | null;
  /** The video behind an id, for the AI script injected beside this one. */
  element(vid: number): HTMLVideoElement | null;
  flash(vid: number): void;
  /** The text on screen now, top to bottom, a slash between two subtitles. For tests. */
  showing(): string;
  /** True while the control bar is showing. For tests. */
  barShown(): boolean;
}

declare global {
  var __tsdb: ContentApi | undefined;
}

if (!globalThis.__tsdb) globalThis.__tsdb = create();

/** The bar is seen for this long when the popup is first opened on a page. */
const BAR_PEEK_MS = 4000;

/** Videos the bar was closed on, for as long as the tab is open. */
const KEY_CLOSED = 'tsdb-bar-closed';

function readClosed(): string[] {
  try {
    const got = JSON.parse(sessionStorage.getItem(KEY_CLOSED) ?? '[]');
    return Array.isArray(got) ? got : [];
  } catch {
    return closedHere;
  }
}

let closedHere: string[] = [];

function saveClosed(keys: string[]): void {
  closedHere = keys;
  try {
    sessionStorage.setItem(KEY_CLOSED, JSON.stringify(keys));
  } catch {
    // A page without storage: it is closed until the page is left.
  }
}

/** The next one in the same player has another length or address. */
const videoKey = (v: HTMLVideoElement) =>
  `${location.pathname}${location.search} ${Math.round(lengthOf(v))}`;

function create(): ContentApi {
  const ids = new WeakMap<HTMLVideoElement, number>();
  const byId = new Map<number, WeakRef<HTMLVideoElement>>();
  let next = 1;
  let style: Style = DEFAULT_STYLE;
  let settings: Settings = DEFAULT_SETTINGS;
  let dual: Dual = DEFAULT_DUAL;
  let overlay: Overlay | null = null;
  let loaded: Loaded | null = null;
  let cues: Cue[] = [];
  /** The second subtitle as its file has it, to time again when the first one changes. */
  let second: SecondRequest | null = null;
  let timed: Cue[] = [];
  let setup: Setup | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** What the video with the bar was playing when that was put on it. */
  let film = { src: '', duration: 0, page: '' };

  watchStreams();
  watchLive();
  watchKeys();
  globalThis.__tsdbKeys = (e) => overlay?.key(e) ?? false;

  chrome.storage.sync
    .get([KEY_STYLE, KEY_SETTINGS, KEY_DUAL])
    .then((got) => {
      style = readStyle(got[KEY_STYLE]);
      settings = readSettings(got[KEY_SETTINGS]);
      dual = readDual(got[KEY_DUAL]);
      overlay?.setStyle(style);
      overlay?.setDual(dual);
      overlay?.setRemoveHi(settings.hi === 'remove');
    })
    .catch(() => {});
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes[KEY_STYLE]) {
      style = readStyle(changes[KEY_STYLE].newValue);
      overlay?.setStyle(style);
    }
    if (changes[KEY_DUAL]) {
      dual = readDual(changes[KEY_DUAL].newValue);
      overlay?.setDual(dual);
    }
    if (changes[KEY_SETTINGS]) {
      const was = settings.bar;
      settings = readSettings(changes[KEY_SETTINGS].newValue);
      overlay?.setRemoveHi(settings.hi === 'remove');
      // Turned on again: also where it was closed.
      if (settings.bar && !was) saveClosed([]);
      refresh();
    }
  });

  const idOf = (v: HTMLVideoElement) => {
    let id = ids.get(v);
    if (id === undefined) {
      id = next++;
      ids.set(v, id);
      byId.set(id, new WeakRef(v));
    }
    return id;
  };

  /** The subtitle comes off. The bar stays, to find another. */
  const clear = () => {
    const ai = globalThis.__tsdbAi;
    if (ai?.status().phase.startsWith('sync')) ai.stop();
    drop();
    offer();
  };

  const barOn = (v: HTMLVideoElement) => settings.bar && !readClosed().includes(videoKey(v));

  /**
   * Another video is in the player: what was found, said or written for the one before goes,
   * and the bar is offered afresh. An ad is too short for that. A subtitle, or a run that
   * writes one, waits for the film to come back after it.
   */
  const turn = () => {
    if (!overlay) return;
    const { currentSrc: src, duration } = overlay.video;
    const page = location.pathname + location.search;
    // A broadcast has a new address after an ad, and a length once it ends.
    if (page === film.page && isLive(overlay.video)) {
      film = { src, duration: Number.POSITIVE_INFINITY, page };
      return;
    }
    // Not known yet: a player that feeds the video itself may say it is without an end at first.
    if (!duration || !Number.isFinite(duration)) return;
    const same = src === film.src || !film.duration || Math.abs(duration - film.duration) < 0.5;
    if (same && (src === film.src || page === film.page || !film.duration)) {
      film = { src, duration, page: src === film.src ? film.page : page };
      return;
    }
    const ai = globalThis.__tsdbAi;
    const now = ai?.status();
    const writes = now && !now.find && /^(loading|listening|live|paused|complete)$/.test(now.phase);
    if (loaded || writes) {
      if (duration < FILM && page === film.page) return;
      if (loaded && overlay.here()) {
        film = { src, duration, page };
        return;
      }
    }
    ai?.stop();
    drop();
    offer();
    overlay?.peek(BAR_PEEK_MS);
  };

  /** For the search on the video. */
  const search = (video: HTMLVideoElement): SearchActions => ({
    guess() {
      try {
        return nameOnly(pageHint(document, video, location.hostname).hint.title ?? '');
      } catch {
        return '';
      }
    },
    suggest: (q) => ask('tsdb-titles', { q }),
    seasons: (imdb) => ask('tsdb-seasons', { imdb }),
    async poster(path) {
      try {
        const bytes = Uint8Array.from(atob(await ask('tsdb-poster', { path })), (c) =>
          c.charCodeAt(0),
        );
        return await createImageBitmap(new Blob([bytes]));
      } catch {
        // No poster is fine.
        return null;
      }
    },
    async pick(hint, name) {
      const language = setup?.languages[0] ?? 'en';
      const was = videoKey(video);
      const file = fileName(video.currentSrc);
      const got = await ask('tsdb-subtitle', {
        hint,
        language,
        video: { duration: isLive(video) ? 0 : video.duration || 0, ...(file ? { file } : {}) },
      });
      if (!got) return t('res.noneLang', languageLabel(language));
      // Another video by now.
      if (overlay?.video !== video || videoKey(video) !== was) return null;
      await globalThis.__tsdb?.load({ ...got, vid: idOf(video) });
      overlay?.tell(name);
      return null;
    },
  });

  const refresh = () => {
    turn();
    if (!overlay) return;
    overlay.setBar(barOn(overlay.video));
    overlay.setStatus(
      globalThis.__tsdbAi?.status() ?? { phase: 'idle' },
      !unreadable(overlay.video),
      isLive(overlay.video),
    );
  };

  const close = (video: HTMLVideoElement) => {
    saveClosed([...readClosed(), videoKey(video)]);
    refresh();
  };

  const draw = (video: HTMLVideoElement, lines: Cue[], language: string) => {
    const vid = idOf(video);
    const go = (fn: (s: Setup) => unknown) => () => {
      if (setup) fn({ ...setup, vid });
      refresh();
    };
    film = {
      src: video.currentSrc,
      duration: lengthOf(video),
      page: location.pathname + location.search,
    };
    overlay = new Overlay(video, lines, {
      style,
      dual,
      language,
      removeHi: settings.hi === 'remove',
      bar: barOn(video),
      actions: {
        shift: (d) => offset((loaded?.offsetMs ?? 0) + d),
        size: resize,
        hide: () => hide(!loaded?.hidden),
        remove: clear,
        swap,
        hideSecond: () => hideSecond(!loaded?.second?.hidden),
        identify: go((s) => globalThis.__tsdbAi?.find({ ...s, spoken: '' })),
        transcribe: go((s) => globalThis.__tsdbAi?.start(s)),
        sync: go(() => {
          const ai = globalThis.__tsdbAi;
          if (ai?.status().phase === 'syncing') ai.stop();
          else ai?.sync(vid);
        }),
        stop: go(() => globalThis.__tsdbAi?.finish()),
        open() {
          const ai = globalThis.__tsdbAi;
          if (!unreadable(video) && !loaded) ai?.warm();
        },
        close() {
          // Nothing goes on that there is no way to stop any more.
          void globalThis.__tsdbAi?.finish();
          close(video);
        },
        closeAll() {
          globalThis.__tsdbAi?.stop();
          clear();
          close(video);
        },
        search: search(video),
        // The player of a protected video may stop with an error when that is seeked from outside.
        ...(video.mediaKeys ? {} : { repeat: () => overlay?.repeat() }),
      },
    });
    refresh();
    timer ??= setInterval(refresh, 500);
  };

  /** The bar by itself. */
  const offer = () => {
    const video = setup && byId.get(setup.vid)?.deref();
    if (video?.isConnected && !overlay) draw(video, [], '');
  };

  const drop = () => {
    clearInterval(timer);
    timer = undefined;
    overlay?.destroy();
    overlay = null;
    loaded = null;
    second = null;
    cues = [];
    timed = [];
  };

  // Naming a film ends with it: what is heard next is another.
  document.addEventListener(
    'emptied',
    (e) => {
      const ai = globalThis.__tsdbAi;
      if (e.target === overlay?.video && ai?.status().find) ai.stop();
      refresh();
    },
    true,
  );
  // A page may also make a new element for the next film.
  const played = (e: Event) => {
    const was = overlay?.video ?? (setup && byId.get(setup.vid)?.deref());
    // Where the one before is gone the next need not play yet.
    const v = videosOf(e).find((x) => (!x.paused || !was?.isConnected) && isFilm(x));
    if (!setup || !v) return refresh();
    const busy = loaded || (globalThis.__tsdbAi?.status().phase ?? 'idle') !== 'idle';
    if (v === was || (was?.isConnected && (busy || !was.paused))) return refresh();
    globalThis.__tsdbAi?.stop();
    drop();
    setup = { ...setup, vid: idOf(v) };
    offer();
    overlay?.peek(BAR_PEEK_MS);
  };
  for (const e of ['loadedmetadata', 'playing', INSIDE]) document.addEventListener(e, played, true);

  const state = (): Loaded | null => (loaded && overlay?.here() ? { ...loaded } : null);

  const offset = (ms: number) => {
    if (!loaded || !overlay) return null;
    loaded.offsetMs = Math.round(ms);
    overlay.setOffset(loaded.offsetMs);
    return state();
  };

  const hide = (hidden: boolean) => {
    if (!loaded || !overlay) return null;
    loaded.hidden = hidden;
    overlay.setHidden(hidden);
    return state();
  };

  const syncSecond = () => {
    const s = loaded?.second;
    overlay?.setSecond(s ? timed : [], s?.offsetMs ?? 0, s?.hidden ?? false);
    return state();
  };

  const besideFirst = (c: Cue[]) => beside(spoken(c), spoken(cues));

  const loadSecond = async (req: SecondRequest) => {
    if (loaded?.vid !== req.vid) return null;
    const first = cues;
    second = req;
    const p = await besideFirst(req.cues);
    // Another was picked in the meantime, for either of them.
    if (!loaded || second !== req || cues !== first) return state();
    const sure = p.sure >= LIMITS.enough;
    const moved = req.cues.flatMap((c) => {
      const at = put(p, [c.start / 1000, c.end / 1000]);
      return at ? [{ ...c, start: Math.round(at[0] * 1000), end: Math.round(at[1] * 1000) }] : [];
    });
    timed = together(first, sure ? moved : req.cues);
    loaded.second = {
      label: req.label,
      language: req.language,
      id: req.id,
      count: req.cues.length,
      offsetMs: 0,
      hidden: false,
      timed: sure,
    };
    return syncSecond();
  };

  const hideSecond = (hidden: boolean) => {
    if (loaded?.second) loaded.second.hidden = hidden;
    return syncSecond();
  };

  /** Over or under the first, from the bar; saved, as resize() is. */
  const swap = () => {
    dual = { ...dual, place: dual.place === 'below' ? 'above' : 'below' };
    overlay?.setDual(dual);
    void chrome.storage.sync.set({ [KEY_DUAL]: dual }).catch(() => {});
  };

  /** Text size from the bar: saved like the popup saves it, so every frame follows. */
  const resize = (delta: number) => {
    const [lo, hi] = STYLE_LIMITS.size;
    style = {
      ...style,
      size: Math.round(Math.min(hi, Math.max(lo, style.size + delta)) * 10) / 10,
    };
    overlay?.setStyle(style);
    void chrome.storage.sync.set({ [KEY_STYLE]: style }).catch(() => {});
  };

  return {
    scan() {
      const videos = findVideos(document)
        .map((v) => ({ v, r: v.getBoundingClientRect() }))
        // Hidden, tiny and ad-slot videos are not what anybody wants subtitled.
        .filter(({ r }) => r.width >= 120 && r.height >= 68)
        .sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
      const info: VideoInfo[] = videos.map(({ v, r }) => {
        const file = fileName(v.currentSrc);
        return {
          vid: idOf(v),
          width: Math.round(r.width),
          height: Math.round(r.height),
          duration: Number.isFinite(lengthOf(v)) ? lengthOf(v) : 0,
          live: isLive(v),
          currentTime: v.currentTime,
          paused: v.paused,
          aiBlocked: unreadable(v),
          ...(file ? { file } : {}),
        };
      });
      let found: Found = { hint: {}, strength: 0 };
      try {
        found = pageHint(document, videos[0]?.v ?? null, location.hostname);
      } catch {
        // A page that breaks the guess still gets its videos listed.
      }
      return {
        url: location.href,
        top: window === window.top,
        videos: info,
        hint: found.hint,
        strength: found.strength,
        ...(found.also?.length ? { also: found.also } : {}),
        loaded: state(),
        closed: Boolean(videos[0] && readClosed().includes(videoKey(videos[0].v))),
      };
    },

    setup(s) {
      const first = !setup;
      setup = s;
      if (s) useMessages(s.locale, s.words);
      // A subtitle keeps the bar it has. A run started from the bar goes on.
      const v = overlay?.video;
      if (loaded && (state() || (v?.isConnected && !(v.duration >= FILM)))) return;
      const was = loaded ? null : overlay;
      drop();
      offer();
      // What a run has written so far.
      if (was && overlay?.video === was.video) overlay.setCues(was.cues, was.language);
      if (first) overlay?.peek(BAR_PEEK_MS);
    },

    film(s) {
      // The popup came first.
      if (setup) return true;
      const films = findVideos(document).filter(isFilm);
      const v = films.find((f) => !f.paused) ?? films[0];
      if (v) this.setup({ ...s, vid: idOf(v) });
      return Boolean(v);
    },

    streams,

    cues: (vid) => (loaded?.vid === vid ? cues : []),

    retime(moved) {
      if (!loaded || !overlay) return;
      cues = moved;
      loaded.count = moved.length;
      overlay.setCues(moved);
      offset(0);
      if (second) void loadSecond(second);
    },

    write(vid, lines, language) {
      const video = byId.get(vid)?.deref();
      if (loaded || !video?.isConnected) return;
      if (overlay?.video === video) return overlay.setCues(lines, language);
      if (!lines.length) return;
      drop();
      draw(video, lines, language);
    },

    keep(vid, lines, language) {
      return this.load({ vid, cues: lines, label: t('ai.title'), language, id: 0 });
    },

    reopen() {
      saveClosed([]);
      refresh();
      overlay?.peek(BAR_PEEK_MS);
    },

    async load(req) {
      const video = byId.get(req.vid)?.deref();
      if (!video?.isConnected) return null;
      globalThis.__tsdbAi?.stop();
      // An ad or the next video took its place.
      if (!state()) drop();
      // Another file for the same video keeps the second subtitle, timed to the new one.
      // One found under another title is another film's, and goes.
      const same =
        !second?.id ||
        !loaded?.hint ||
        !req.hint ||
        JSON.stringify(loaded.hint) === JSON.stringify(req.hint);
      const kept =
        loaded?.vid === req.vid && second?.language !== req.language && same ? second : null;
      const was = kept && loaded?.second;
      const wasTimed = timed;
      drop();
      cues = req.cues;
      loaded = {
        vid: req.vid,
        label: req.label,
        language: req.language,
        id: req.id,
        count: req.cues.length,
        offsetMs: 0,
        hidden: false,
        ...(req.hint ? { hint: req.hint } : {}),
        second: null,
      };
      draw(video, req.cues, req.language);
      // It stays on screen as it was until it is compared with the new first one.
      if (was) {
        loaded.second = was;
        timed = wasTimed;
        syncSecond();
      }
      return kept ? loadSecond(kept) : state();
    },

    offset,
    hide,
    clear,
    loadSecond,
    hideSecond,
    timing: async (c) => (await besideFirst(c)).sure,

    offsetSecond(ms) {
      if (loaded?.second) loaded.second.offsetMs = Math.round(ms);
      return syncSecond();
    },

    clearSecond() {
      second = null;
      timed = [];
      if (loaded) loaded.second = null;
      return syncSecond();
    },

    element(vid) {
      const v = byId.get(vid)?.deref();
      return v?.isConnected ? v : null;
    },

    flash(vid) {
      const v = byId.get(vid)?.deref();
      if (!v) return;
      const before = v.style.outline;
      v.style.outline = '4px solid #0a84ff';
      setTimeout(() => {
        v.style.outline = before;
      }, 900);
    },

    showing() {
      return overlay?.text() ?? '';
    },

    barShown() {
      return overlay?.barShown() ?? false;
    },
  };
}
