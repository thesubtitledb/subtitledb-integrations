/**
 * Injected into every frame of the tab when the popup opens, and only then. It finds
 * the videos, says what is playing, and draws the subtitle the popup hands it. The
 * popup reaches it through scripting.executeScript calling `globalThis.__tsdb`, which
 * lives in the extension's isolated world: the page cannot see or call it.
 *
 * Injecting twice is harmless: the second run finds the first instance and stops.
 */
import { beside, LIMITS, put, spoken } from '@subtitledb/autosync/beside';
import { type Cue, type CueTitle, localeLanguages, type MediaHint } from '@subtitledb/core';
import { unreadable } from './ai-check.js';
import { movedBy, together } from './cues.js';
import { barless, FILM, findVideos, INSIDE, isFilm, videosOf } from './film.js';
import { type FitVideo, fileName } from './fit.js';
import { type Found, outdated, pageHint } from './hint.js';
import { languageLabel, t, useMessages } from './i18n.js';
import { HOST, watchKeys } from './keys.js';
import { isLive, lengthOf, watchLive } from './live.js';
import { sameLanguage, targetFrom } from './mt-files.js';
import { cleanTitle, nameOnly, siteNames } from './names.js';
import {
  asSuggestion,
  fullName,
  namesakes,
  type PageName,
  toAskAbout,
  toLookUp,
  yearIn,
} from './offers.js';
import { Overlay } from './overlay.js';
import { CLOSE, KNOWN, meeting, tighten } from './pair.js';
import type { Near } from './progress.js';
import { hintOf, type SearchActions } from './searchbox.js';
import {
  type AiStatus,
  ask,
  DEFAULT_DUAL,
  DEFAULT_SETTINGS,
  DEFAULT_STYLE,
  type Dual,
  type FrameScan,
  inSync,
  KEY_DUAL,
  KEY_LANG,
  KEY_SETTINGS,
  KEY_STYLE,
  KEY_TO,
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
  type Translation,
  type VideoInfo,
  within,
} from './shared.js';
import { streams, watchStreams } from './streams.js';
import type { Suggestion } from './titles.js';
import type { Translated } from './translated.js';

export interface ContentApi {
  scan(): FrameScan;
  /**
   * The largest film of the page, or the one that plays: the bar goes there, if nothing holds it
   * where it is. True when there is one now.
   */
  look(v: HTMLVideoElement): boolean;
  /** The popup was opened on this video, or on one of another frame: the bar is offered here. */
  setup(s: Setup | null): void;
  /** What the bar needs to know, before it is on anything. */
  prepare(s: Omit<Setup, 'vid'>): void;
  /** It has that, or is not wanted here. */
  ready(): boolean;
  /** The site wants no bar on it, and the viewer has not asked for one by opening the popup. */
  barless(v: HTMLVideoElement): boolean;
  /** The playlists the page has fetched. */
  streams(): string[];
  /** The lines on this video, on its own clock. */
  cues(vid: number): Cue[];
  /** The lines on screen, put in time: they are its own clock from here on. The second follows. */
  retime(cues: Cue[]): Promise<void>;
  /** Auto sync starts, or has put them in time. */
  synced(on: boolean): void;
  /** The lines of the second subtitle as its file has them, where they are not known to be in time. */
  untimed(): Cue[];
  /** Those lines put in time by themselves, unless there are others by now. */
  retimeSecond(was: Cue[], cues: Cue[]): void;
  /** The film or the episode that the page names by its id. */
  named(vid: number): MediaHint | null;
  /** Which titles to ask the viewer about: by what the page calls it, and these of the sound. */
  offers(vid: number, close: CueTitle[]): Promise<Suggestion[]>;
  /** Puts the subtitle of one of them on. */
  take(s: Suggestion): void;
  load(req: LoadRequest): Promise<Loaded | null>;
  /** What AI transcription has written so far is drawn. None: it goes. */
  write(vid: number, cues: Cue[], language: string): void;
  /** And now it becomes the subtitle. */
  keep(vid: number, cues: Cue[], language: string): Promise<Loaded | null>;
  /** The bar is wanted again on a video it was closed on. */
  reopen(): void;
  offset(ms: number): Loaded | null;
  /** The timing its file came with. */
  reset(): Promise<Loaded | null>;
  hide(hidden: boolean): Loaded | null;
  clear(): void;
  /** Put a second subtitle with the one on screen, timed to it. */
  loadSecond(req: SecondRequest): Promise<Loaded | null>;
  /** What the menu on the video shows beside the run itself. */
  near(): Near | null;
  /** A run says something else than before. */
  tell(): void;
  /** What runs, or what a press on the video is about to start. */
  status(): AiStatus;
  /** Shows the lines in another language, unless there is a subtitle in that: then it asks. */
  translate(to: string): Promise<void>;
  /** The answer: that subtitle, or a translation all the same, or neither. */
  answer(use: boolean | null): Promise<void>;
  /** As they were written. */
  original(): void;
  /** How well these cues go with the subtitle on screen: see `KNOWN` in pair.ts. */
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

/** Tells the box of an extension that was updated since to go: it cannot do anything any more. */
const YIELD = 'tsdb-yield';
const alive = () => Boolean(chrome.runtime?.id);

/** One for each frame, whoever is first: spot.ts, or the popup. */
export function start(): ContentApi {
  globalThis.__tsdb ??= create();
  return globalThis.__tsdb;
}

/** The bar is seen for this long when the popup is first opened on a page. */
const BAR_PEEK_MS = 4000;

/** An ad or a clip says so at once, but a player may begin with the length of what it has. */
const SHORT_MS = 2500;

/** Files tried for the second subtitle before the best timed of them is kept. */
const SECONDS_TRIED = 3;
/** Seconds a subtitle is looked for before it is translated without. */
const LOOK_UP_S = 10;

/** The language some lines are in, or ''. */
async function guessed(cues: Cue[]): Promise<string> {
  const text = cues.slice(0, 200).map((c) => c.text.replace(/<[^>]+>/g, ''));
  const got = await chrome.i18n.detectLanguage(text.join('\n')).catch(() => null);
  const code = got?.languages[0]?.language ?? '';
  return /^zh-(TW|Hant)/.test(code) ? 'zt' : code.replace(/^iw/, 'he').split('-')[0] || '';
}

/** So long what a press says has to be drawn, before the work begins. */
const DRAWN = 30;

const starts = (find: boolean): AiStatus => ({
  phase: 'loading',
  step: 'engine',
  loaded: 0,
  total: 0,
  quality: 'fast',
  find,
});

const pageNow = () => location.pathname + location.search;

/**
 * Videos the bar was closed on. It is not kept: a page that is loaded again has its bar again.
 * A player may tell no length at first, or a wrong one, so the same source is the same video.
 */
let closed: Array<{ page: string; duration: number; src: string; on: WeakRef<HTMLVideoElement> }> =
  [];

const closing = (v: HTMLVideoElement) => ({
  page: pageNow(),
  duration: lengthOf(v),
  src: v.currentSrc,
  on: new WeakRef(v),
});

function isClosed(v: HTMLVideoElement): boolean {
  const now = closing(v);
  const at = closed.findIndex((c) => {
    if (c.page !== now.page) return false;
    if (c.on.deref() === v && c.src === now.src) return true;
    if (!c.duration || !now.duration || c.duration === now.duration) return true;
    return Math.abs(c.duration - now.duration) < 2;
  });
  const c = closed[at];
  if (!c) return false;
  // What was not known when it was closed is filled in; the next film must not take its place.
  if (!c.duration || (c.on.deref() === v && c.src === now.src))
    closed[at] = { ...now, duration: now.duration || c.duration };
  return true;
}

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
  /** One in this language is looked for. */
  let seeking: { to: string } | null = null;
  let timed: Cue[] = [];
  let setup: Setup | null = null;
  /** The popup was opened on this video, whatever its length. */
  let chosen = false;
  /** It was opened in this frame: the bar is there also where the site wants none. */
  let overruled = false;
  /** It was opened on one of another frame, and nothing has played here since. */
  let away = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** The lines as they were written, whatever they are shown in. */
  /** The first subtitle as its file has it, once auto sync has moved it. */
  let own: Cue[] | null = null;
  /** And the second one, where that was heard for itself. */
  let own2: SecondRequest | null = null;
  let raw: { cues: Cue[]; language: string } = { cues: [], language: '' };
  let translated: Translated | null = null;
  /** A subtitle in this language is looked for, to have in place of a translation. */
  let sought: { to: string } | null = null;
  let question: { to: string; got: Omit<LoadRequest, 'vid'> } | null = null;
  /** What was last translated into. */
  let into: string | null = null;
  /** What a press started, until that itself says how it goes. */
  let pressed: AiStatus | null = null;
  /** The last press. */
  let last: object | null = null;
  /** Since when the video with the bar is too short for it, or 0. */
  let short = 0;
  /** What the video with the bar was playing when that was put on it. */
  let film = { src: '', duration: 0, page: '', title: '' };

  watchStreams();
  watchLive();
  watchKeys();
  globalThis.__tsdbKeys = (e) => overlay?.key(e) ?? false;

  chrome.storage.sync
    .get([KEY_STYLE, KEY_SETTINGS, KEY_DUAL, KEY_TO])
    .then((got) => {
      into = (got[KEY_TO] as string | undefined) ?? null;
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
    if (changes[KEY_TO]) into = (changes[KEY_TO].newValue as string | undefined) ?? null;
    const lang = changes[KEY_LANG]?.newValue;
    if (typeof lang === 'string') speak(lang);
    if (changes[KEY_SETTINGS]) {
      const was = settings.bar;
      settings = readSettings(changes[KEY_SETTINGS].newValue);
      overlay?.setRemoveHi(settings.hi === 'remove');
      // Turned on again: also where it was closed.
      if (settings.bar && !was) closed = [];
      refresh();
    }
  });

  /** Subtitles are looked for in this language. */
  const speak = (code: string) => {
    if (setup) setup = { ...setup, languages: [code] };
    overlay?.setLanguage(code);
  };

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

  const unwanted = (v: HTMLVideoElement) => !overruled && barless(v);
  const barOn = (v: HTMLVideoElement) => settings.bar && !unwanted(v) && !isClosed(v);

  /**
   * Another video is in the player: what was found, said or written for the one before goes,
   * and the bar is offered afresh. An ad is too short for that. A subtitle, or a run that
   * writes one, waits for the film to come back after it.
   */
  const turn = () => {
    if (!overlay) return;
    const { currentSrc: src, duration } = overlay.video;
    const page = pageNow();
    const { title } = document;
    const live = isLive(overlay.video);
    // A broadcast has a new address after an ad, and a length once it ends.
    if (live && page === film.page) {
      film = { src, duration: Number.POSITIVE_INFINITY, page, title };
      short = 0;
      return;
    }
    // A site may give the film another address, or another title, while it is on.
    const next = src && film.src && src !== film.src && page !== film.page && title !== film.title;
    // An ad, or a clip that did not say so at first.
    if (duration < FILM && !live && !chosen && !busy()) {
      short ||= performance.now();
      if (performance.now() - short > SHORT_MS) drop();
      return;
    }
    short = 0;
    // Not known yet: a player that feeds the video itself may say it is without an end at first.
    if (!duration || !Number.isFinite(duration)) {
      // The next film is there and was not played yet: nothing of the one before is for it.
      if (!next || !overlay.video.paused || live) return;
      globalThis.__tsdbAi?.stop();
      drop();
      return offer();
    }
    const same = film.duration
      ? src === film.src || Math.abs(duration - film.duration) < 0.5
      : !next;
    if (same && (src === film.src || page === film.page || !film.duration)) {
      film = { src, duration, page: src === film.src ? film.page : page, title };
      return;
    }
    const ai = globalThis.__tsdbAi;
    const now = ai?.status();
    const writes = now && !now.find && /^(loading|listening|live|paused|complete)$/.test(now.phase);
    if (loaded || writes) {
      if (duration < FILM && page === film.page) return;
      if (loaded && !next && overlay.here()) {
        film = { src, duration, page, title };
        return;
      }
    }
    ai?.stop();
    drop();
    offer();
    overlay?.peek(BAR_PEEK_MS);
  };

  const fitOf = (video: HTMLVideoElement): FitVideo => {
    const file = fileName(video.currentSrc);
    return { duration: isLive(video) ? 0 : video.duration || 0, ...(file ? { file } : {}) };
  };

  /** For the search on the video. */
  const searched: SearchActions['last'] = { picked: null };
  const search = (video: HTMLVideoElement): SearchActions => ({
    guess() {
      try {
        return nameOnly(pageHint(document, video, location.hostname).hint.title ?? '');
      } catch {
        return '';
      }
    },
    suggest: (q) => within(ask('tsdb-titles', { q }), 15),
    seasons: (imdb) => within(ask('tsdb-seasons', { imdb }), 15),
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
    counts: (q) => within(ask('tsdb-counts', { q }), 15),
    files: (hint) =>
      within(
        ask('tsdb-files', { hint, language: setup?.languages[0] ?? 'en', video: fitOf(video) }),
        15,
      ),
    now: () => loaded?.id ?? 0,
    last: searched,
    async pick(hint, name, id) {
      const language = setup?.languages[0] ?? 'en';
      const { currentSrc: src, duration } = video;
      const page = pageNow();
      const file = { hint, language, video: fitOf(video), ...(id ? { id } : {}) };
      const got = await within(ask('tsdb-subtitle', file), 40);
      if (!got) return t('res.noneLang', languageLabel(language));
      // Another video by now.
      const other = video.duration !== duration && video.currentSrc !== src && duration > 0;
      if (overlay?.video !== video || page !== pageNow() || other) return null;
      await globalThis.__tsdb?.load({ ...got, vid: idOf(video) });
      overlay?.tell(name);
      // The language last shown second comes along.
      if (dual.lang && dual.lang !== got.language && !loaded?.second)
        void findSecond(dual.lang, false);
      return null;
    },
  });

  /** Looks for its subtitle, and says so, or that there is none. */
  const putOn = (video: HTMLVideoElement, hint: MediaHint, name: string, none = () => {}) => {
    const mine = overlay;
    overlay?.asks(true);
    search(video)
      .pick(hint, name)
      .then((no) => {
        if (no) none();
        return no;
      })
      // That can be tried again.
      .catch(() => t('ai.err'))
      .then((wrong) => {
        // With another subtitle there is another box, which says so itself.
        if (wrong || overlay === mine) overlay?.asks(false, wrong ?? '');
        refresh();
      });
  };

  /** Asked about, and there was no subtitle of it. */
  let refused = new Set<string>();
  const take = (video: HTMLVideoElement, s: Suggestion) => {
    const hint = hintOf(s);
    if (hint) putOn(video, hint, fullName(s), () => refused.add(fullName(s)));
  };

  const titles = (q: string) => within(ask('tsdb-titles', { q }), 8);

  /** The titles there are of the name the page has for this video. */
  const called = async (video: HTMLVideoElement): Promise<Suggestion[]> => {
    const { hint, also = [] } = pageHint(document, video, location.hostname);
    const { title, year: _, ...rest } = hint;
    // What else a page gives as the year is often that of the upload.
    const said = document.querySelector('meta[property="og:title"]')?.getAttribute('content') ?? '';
    const year = yearIn(document.title) ?? yearIn(said);
    const more = year ? { ...rest, year } : rest;
    const names: PageName[] = [
      ...(title ? [{ ...more, title }] : []),
      ...also.map((a) => ({ title: a })),
    ];
    if (window !== window.top) {
      // The page around a player knows more than the player.
      const tab = await ask('tsdb-tab', {});
      const { title, ...more } = cleanTitle(tab.title, siteNames(null, tab.host));
      if (title) names.push({ ...more, title });
    }
    for (const name of toLookUp(names)) {
      // With the year it is found among many of that name. The page may be a year or two off.
      for (const q of new Set([`${name.title} ${name.year ?? ''}`.trim(), name.title])) {
        const got = namesakes(name, await titles(q));
        if (got.length) return got;
      }
    }
    return [];
  };
  /** They are looked up once. */
  let known: { of: string; got: Promise<Suggestion[]> } | null = null;

  let noted = '';
  const refresh = () => {
    // Says of which film it is while that is on.
    if (pageNow() !== noted) {
      noted = pageNow();
      outdated(document);
    }
    // Updated since. A subtitle stays until the page is left.
    if (!alive() && !loaded) return drop();
    turn();
    if (!overlay) return;
    overlay.setBar(barOn(overlay.video));
    overlay.setTranslation(translation());
    overlay.setSynced(inSync(loaded));
    pairs();
    overlay.setStatus(status(), !unreadable(overlay.video), isLive(overlay.video));
  };

  // ---- the lines in another language

  const running = () => {
    const s = globalThis.__tsdbAi?.status();
    return s && /^(loading|listening|live|paused|hearing|syncing)$/.test(s.phase) ? s : null;
  };

  /** What runs, one thing at a time. A translation follows what is being written. */
  const status = (): AiStatus => {
    if (pressed) return pressed;
    const none = { loaded: 0, total: 0, ready: false, done: 0, count: 0 };
    if (sought) return { phase: 'translating', ...none, to: sought.to, search: true };
    const runs = running();
    const s = translated?.state;
    if (s && !s.error && (raw.cues.length ? !(s.ready && runs) : !runs)) {
      if (!s.ready || s.done < s.count) return { phase: 'translating', ...s, search: false };
      return { phase: 'translated', to: s.to };
    }
    if (s?.error && !runs) return { phase: 'error', message: s.error };
    const now = globalThis.__tsdbAi?.status() ?? { phase: 'idle' };
    if (!('offers' in now) || !now.offers) return now;
    const { offers, ...rest } = now;
    const left = offers.filter((o) => !refused.has(fullName(o)));
    return left.length ? { ...rest, offers: left } : rest;
  };

  const translation = (): Translation => {
    const runs = running();
    const from = raw.language || (runs && 'language' in runs && runs.language) || '';
    const wanted = [setup?.languages[0], into, ...localeLanguages()];
    return {
      can: raw.cues.length > 0 || Boolean(runs && !runs.find && runs.phase !== 'syncing'),
      from,
      to: sought?.to ?? (translated && !translated.state.error ? translated.state.to : null),
      next: targetFrom(from, wanted),
      question: question && { to: question.to, title: question.got.label },
    };
  };

  /** Draws them, in whichever language. */
  const show = (lines: Cue[], language: string) => {
    raw = { cues: lines, language };
    const by = translated;
    by?.feed(lines);
    const now = by?.lines();
    overlay?.setCues(now ?? lines, now && by ? by.state.to : language);
    if (by && lines.length) void begins(by);
  };

  /** The model is chosen by the language, which a file from disk does not say. */
  const begins = async (by: Translated) => {
    const from = raw.language || (await guessed(raw.cues));
    if (translated !== by || !from) return;
    if (sameLanguage(from, by.state.to)) return original();
    by.start(from);
  };

  const original = () => {
    sought = null;
    question = null;
    translated?.stop();
    translated = null;
    show(raw.cues, raw.language);
    refresh();
  };

  const translate = async (to: string, anyway = false) => {
    const video = overlay?.video;
    if (!video) return;
    if (translated) original();
    question = null;
    const mine = { to };
    sought = mine;
    into = to;
    refresh();
    void chrome.storage.sync.set({ [KEY_TO]: to }).catch(() => {});
    const still = () => sought === mine && overlay?.video === video;
    const got = anyway ? null : await ready(video, to);
    if (!still()) return;
    if (got) question = { to, got };
    else {
      if (!globalThis.__tsdbAi) await ask('tsdb-film', {}).catch(() => {});
      if (!still()) return;
      translated =
        globalThis.__tsdbAi?.translator(
          to,
          () => video.currentTime * 1000 - (loaded?.offsetMs ?? 0),
          () => {
            show(raw.cues, raw.language);
            refresh();
          },
        ) ?? null;
      show(raw.cues, raw.language);
    }
    sought = null;
    refresh();
  };

  /** The subtitle there is of this film in that language. */
  const ready = async (video: HTMLVideoElement, language: string) => {
    if (isLive(video)) return null;
    try {
      const hint = loaded?.hint ?? pageHint(document, video, location.hostname).hint;
      if (!hint.title && !hint.imdbId && !hint.seriesImdbId) return null;
      return await within(ask('tsdb-subtitle', { hint, language, video: fitOf(video) }), LOOK_UP_S);
    } catch {
      // It is translated then.
      return null;
    }
  };

  const answer = async (use: boolean | null) => {
    const q = question;
    const vid = overlay && idOf(overlay.video);
    question = null;
    refresh();
    if (!q || use === null || vid === null) return;
    if (!use) return translate(q.to, true);
    await globalThis.__tsdb?.load({ ...q.got, vid });
  };

  const close = (video: HTMLVideoElement) => {
    closed.push(closing(video));
    refresh();
  };

  const draw = (video: HTMLVideoElement, lines: Cue[], language: string) => {
    const vid = idOf(video);
    const go = (fn: (s: Setup) => unknown, says?: AiStatus) => () => {
      const mine = {};
      last = mine;
      // At once, whatever that waits for.
      pressed = says ?? null;
      refresh();
      const now = () => {
        if (last !== mine) return;
        pressed = null;
        if (setup && overlay?.video === video) fn({ ...setup, vid });
        refresh();
      };
      const failed = (err: unknown) => {
        console.warn('SubtitleDB: no AI', err);
        if (last !== mine) return;
        pressed = { phase: 'error', message: 'ai.err' };
        refresh();
      };
      // It comes after the bar, and may just be on its way. What was said is drawn first.
      if (!globalThis.__tsdbAi) ask('tsdb-film', {}).then(now, failed);
      else if (says) setTimeout(now, DRAWN);
      else now();
    };
    document.dispatchEvent(new Event(YIELD));
    film = {
      src: video.currentSrc,
      duration: lengthOf(video),
      page: pageNow(),
      title: document.title,
    };
    overlay = new Overlay(video, lines, {
      style,
      dual,
      language,
      removeHi: settings.hi === 'remove',
      bar: barOn(video),
      wanted: setup?.languages[0] ?? 'en',
      actions: {
        language(code) {
          speak(code);
          refused = new Set();
          void chrome.storage.sync.set({ [KEY_LANG]: code }).catch(() => {});
          const hint = loaded?.hint;
          if (!hint || loaded?.language === code) return;
          putOn(video, hint, loaded?.label ?? '');
        },
        take: (s) => take(video, s),
        shift: (d) => offset((loaded?.offsetMs ?? 0) + d),
        size: resize,
        restyle: (next) => restyle(next),
        hide: () => hide(!loaded?.hidden),
        remove: clear,
        swap,
        hideSecond: () => hideSecond(!loaded?.second?.hidden),
        second: (code) => void (code === 'file' || findSecond(code)),
        identify: go((s) => globalThis.__tsdbAi?.find({ ...s, spoken: '' }), starts(true)),
        transcribe: go((s) => globalThis.__tsdbAi?.start(s), starts(false)),
        sync: go(
          () => {
            const ai = globalThis.__tsdbAi;
            if (ai?.status().phase === 'syncing') ai.stop();
            else ai?.sync(vid);
          },
          { phase: 'syncing' },
        ),
        stop() {
          if (status().phase === 'translating') original();
          else go(() => globalThis.__tsdbAi?.finish())();
        },
        translate: (to) => void translate(to),
        answer: (use) => void answer(use),
        original,
        translator(to) {
          const from = raw.language || 'en';
          if (!sameLanguage(from, to)) ask('tsdb-translator', { from, to }).catch(() => {});
        },
        open: () => globalThis.__tsdbAi?.warm(vid),
        // Nothing stays or goes on that there is no way to stop any more.
        close() {
          globalThis.__tsdbAi?.stop();
          clear();
          close(video);
        },
        search: search(video),
        // The player of a protected video may stop with an error when that is seeked from outside.
        ...(video.mediaKeys ? {} : { repeat: () => overlay?.repeat() }),
      },
    });
    raw = { cues: lines, language };
    refresh();
    timer ??= setInterval(refresh, 500);
  };

  /** The bar by itself. */
  const offer = () => {
    const video = setup && byId.get(setup.vid)?.deref();
    if (!video?.isConnected || overlay || !(chosen || isFilm(video))) return;
    // One of the version before still shows a subtitle.
    if (!chosen && document.querySelector(HOST)) return;
    draw(video, [], '');
  };

  const drop = () => {
    clearInterval(timer);
    timer = undefined;
    overlay?.destroy();
    overlay = null;
    translated?.stop();
    translated = null;
    sought = null;
    question = null;
    raw = { cues: [], language: '' };
    loaded = null;
    second = null;
    seeking = null;
    own = null;
    own2 = null;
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
  document.addEventListener(YIELD, () => alive() || drop());

  const busy = () => {
    const { phase } = globalThis.__tsdbAi?.status() ?? { phase: 'idle' };
    return Boolean(loaded) || !/^(idle|error|unknown|identified|synced)$/.test(phase);
  };

  /** Whether `v` is what a player plays in place of `old`, which was there until it was pressed. */
  const instead = (v: HTMLVideoElement, old: HTMLVideoElement): boolean => {
    if (old === v || old.played.length || film.page !== pageNow()) return false;
    if (!old.isConnected) return true;
    if (v.paused || !old.paused) return false;
    const [a, b] = [old.getBoundingClientRect(), v.getBoundingClientRect()];
    const wide = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const high = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    const covered = wide > 0 && high > 0 && wide * high > (a.width * a.height) / 2;
    const long = !old.duration || Math.abs(old.duration - v.duration) < 1;
    return long && (covered || a.width * a.height < 4);
  };

  /** The bar goes to this video. */
  const move = (v: HTMLVideoElement) => {
    const ai = globalThis.__tsdbAi;
    const was = ai?.status();
    // A player may make a new element of the film when it is first played: what was pressed
    // or picked before goes with it.
    const old = overlay?.video;
    const anew = old && instead(v, old);
    const runs =
      (was?.phase === 'loading' && was.waits) ||
      (anew && /^(loading|listening|hearing)$/.test(was?.phase ?? ''));
    const again = runs ? (was && 'find' in was && was.find ? 'find' : 'start') : null;
    const kept = anew && loaded ? { ...loaded, cues, own, more: second } : null;
    const to = anew ? translated?.state.to : undefined;
    ai?.stop();
    drop();
    chosen = false;
    if (!setup) return;
    setup = { ...setup, vid: idOf(v) };
    offer();
    overlay?.peek(BAR_PEEK_MS);
    if (kept) void carry(kept, setup.vid).then(() => (to ? translate(to, true) : undefined));
    else if (again) ai?.[again]({ ...setup, ...(again === 'find' ? { spoken: '' } : {}) });
  };

  const carry = async (
    kept: Loaded & { cues: Cue[]; own: Cue[] | null; more: SecondRequest | null },
    vid: number,
  ) => {
    const { label, language, id, hint } = kept;
    const api = globalThis.__tsdb;
    await api?.load({ vid, cues: kept.cues, label, language, id, ...(hint ? { hint } : {}) });
    own = kept.own;
    if (loaded) Object.assign(loaded, { autoMs: kept.autoMs, synced: kept.synced });
    offset(kept.offsetMs);
    hide(kept.hidden);
    if (kept.more) await loadSecond({ ...kept.more, vid });
  };

  const look = (v: HTMLVideoElement): boolean => {
    if (!v.paused) away = false;
    if (away || !setup) return false;
    const was = overlay?.video ?? byId.get(setup.vid)?.deref();
    // Where the one before is gone the next need not play yet.
    const holds =
      was?.isConnected &&
      !instead(v, was) &&
      (busy() || !was.paused || (v.paused && (chosen || isFilm(was))));
    if (v === was) offer();
    else if (!holds) move(v);
    return Boolean(overlay);
  };

  // A page may also make a new element for the next film.
  const played = (e: Event) => {
    // Without a length it waits for spot.ts, which looks twice.
    const v = videosOf(e).find((x) => x.duration && isFilm(x));
    // The bar does not go from another video to one that is to have none.
    if (v && !unwanted(v)) look(v);
    refresh();
  };
  for (const e of ['loadedmetadata', 'playing', INSIDE]) document.addEventListener(e, played, true);

  const state = (): Loaded | null => (loaded && overlay?.here() ? { ...loaded } : null);

  const offset = (ms: number) => {
    if (!loaded || !overlay) return null;
    loaded.offsetMs = Math.round(ms);
    overlay.setOffset(loaded.offsetMs, loaded.autoMs);
    return state();
  };

  /** The lines of the first subtitle at other times. The second goes with them. */
  const lay = async (lines: Cue[], autoMs: number) => {
    if (!loaded || !overlay) return;
    cues = lines;
    loaded.count = lines.length;
    loaded.autoMs = autoMs;
    show(lines, loaded.language);
    offset(0);
    if (second) await loadSecond(second);
  };

  const hide = (hidden: boolean) => {
    if (!loaded || !overlay) return null;
    loaded.hidden = hidden;
    overlay.setHidden(hidden);
    return state();
  };

  const pairs = () => {
    const on = loaded?.second;
    overlay?.setPair(
      loaded?.language ?? '',
      loaded ? (seeking?.to ?? (on ? on.language || 'file' : '')) : null,
    );
  };

  const syncSecond = () => {
    const s = loaded?.second;
    overlay?.setSecond(s ? timed : [], s?.offsetMs ?? 0, s?.hidden ?? false);
    pairs();
    return state();
  };

  const besideFirst = async (c: Cue[]) => {
    const first = cues;
    const p = await beside(spoken(c), spoken(first));
    if (p.sure < LIMITS.enough) return { score: Math.min(p.sure, 0.99) * KNOWN, cues: c };
    const moved = c.flatMap((x) => {
      const at = put(p, [x.start / 1000, x.end / 1000]);
      return at ? [{ ...x, start: Math.round(at[0] * 1000), end: Math.round(at[1] * 1000) }] : [];
    });
    const close = tighten(first, moved);
    return { score: KNOWN + meeting(first, close), cues: close };
  };

  const loadSecond = async (req: SecondRequest) => {
    if (loaded?.vid !== req.vid) return null;
    const first = cues;
    // The same one, put in time once more.
    const again = second === req;
    if (!again) own2 = null;
    second = req;
    const put = await besideFirst(req.cues);
    // Another was picked in the meantime, for either of them.
    if (!loaded || second !== req || cues !== first) return state();
    timed = together(first, put.cues);
    loaded.second = {
      label: req.label,
      language: req.language,
      id: req.id,
      count: req.cues.length,
      offsetMs: 0,
      hidden: again && Boolean(loaded.second?.hidden),
      timed: put.score >= KNOWN,
    };
    return syncSecond();
  };

  /**
   * The second subtitle by its language: of the files that fit best, the one with the most lines
   * that begin with those on screen. The next film has its own in that language too.
   */
  const findSecond = async (to: string, asked = true) => {
    const video = overlay?.video;
    const on = loaded;
    if (!video || !on) return;
    if (asked) {
      dual = { ...dual, lang: to };
      void chrome.storage.sync.set({ [KEY_DUAL]: dual }).catch(() => {});
    }
    if (!to) {
      if (seeking) overlay?.asks(false);
      seeking = null;
      globalThis.__tsdb?.clearSecond();
      return refresh();
    }
    const mine = { to };
    seeking = mine;
    if (asked) overlay?.asks(true);
    refresh();
    const still = () => seeking === mine && loaded === on;
    let none = '';
    try {
      const hint = on.hint ?? pageHint(document, video, location.hostname).hint;
      if (!hint.title && !hint.imdbId && !hint.seriesImdbId) none = t('dual.needTitle');
      else {
        const like = { ...fitOf(video), ...(on.id ? { file: on.label } : {}) };
        let best: { score: number; got: Omit<LoadRequest, 'vid'> } | null = null;
        for (let skip = 0; skip < SECONDS_TRIED; skip++) {
          const got = await ask('tsdb-subtitle', { hint, language: to, video: like, skip });
          if (!still()) return;
          if (!got) break;
          const { score } = await besideFirst(got.cues);
          if (!best || score > best.score) best = { score, got };
          if (score >= CLOSE) break;
        }
        if (!still()) return;
        if (best) {
          await loadSecond({ ...best.got, vid: on.vid });
          if (best.score < KNOWN) none = t('sync.second');
        } else none = t('res.noneLang', languageLabel(to));
      }
    } catch (err) {
      console.warn('SubtitleDB: no second subtitle', err);
      none = t('res.loadFail');
    }
    if (!still()) return;
    seeking = null;
    if (asked) overlay?.asks(false, none);
    refresh();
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
    restyle({ size: Math.round(Math.min(hi, Math.max(lo, style.size + delta)) * 10) / 10 });
  };

  const restyle = (next: Partial<Style>) => {
    style = readStyle({ ...style, ...next });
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
        closed: Boolean(videos[0] && isClosed(videos[0].v)),
      };
    },

    look,
    barless: unwanted,

    setup(s) {
      const first = !setup?.vid;
      setup = s;
      chosen = Boolean(s);
      overruled ||= chosen;
      away = !s;
      if (s) useMessages(s.locale, s.words);
      // A subtitle keeps the bar it has. A run started from the bar goes on.
      const v = overlay?.video;
      if (loaded && (state() || (v?.isConnected && !(v.duration >= FILM)))) return;
      const was = loaded ? null : overlay;
      const lines = raw;
      const by = translated;
      translated = null;
      drop();
      offer();
      // What a run has written so far.
      if (was && overlay?.video === was.video) {
        translated = by;
        show(lines.cues, lines.language);
      } else by?.stop();
      if (first) overlay?.peek(BAR_PEEK_MS);
    },

    prepare(s) {
      if (setup) return;
      setup = { ...s, vid: 0 };
      useMessages(s.locale, s.words);
    },

    ready: () => Boolean(setup) || away,

    streams,

    cues: (vid) => (loaded?.vid === vid ? cues : []),

    named(vid) {
      const video = byId.get(vid)?.deref();
      const got = video && pageHint(document, video, location.hostname);
      if (!got || got.strength < 3) return null;
      const { imdbId, seriesImdbId, episode } = got.hint;
      return (seriesImdbId && episode) || (imdbId && !episode) ? got.hint : null;
    },

    async offers(vid, close) {
      const video = byId.get(vid)?.deref();
      if (!video) return [];
      const of = `${vid} ${pageNow()} ${document.title}`;
      if (known?.of !== of) {
        known = { of, got: called(video) };
        refused = new Set();
      }
      const mine = known;
      const page = await mine.got.catch((err) => {
        console.info('SubtitleDB: the title of the page was not looked up', err);
        // It is tried again the next time.
        if (known === mine) known = null;
        return [];
      });
      const alike = await Promise.all(
        close.map(asSuggestion).map(async (s) => {
          const same = (await titles(s.name).catch(() => [])).find((x) => x.imdb === s.imdb);
          return same ? { ...s, poster: same.poster } : s;
        }),
      );
      return toAskAbout(page, alike);
    },

    take(s) {
      if (overlay) take(overlay.video, s);
    },

    async retime(moved) {
      if (!loaded || !overlay) return;
      own ??= cues;
      await lay(moved, Math.round(movedBy(own, moved) / 10) * 10);
    },

    async reset() {
      if (!loaded || !(own || loaded.second?.heard)) return offset(0);
      const lines = own ?? cues;
      own = null;
      loaded.synced = false;
      if (loaded.second?.heard && own2) second = own2;
      own2 = null;
      await lay(lines, 0);
      refresh();
      return state();
    },

    synced(on) {
      if (loaded) loaded.synced = on;
      refresh();
    },

    untimed: () => (second && loaded?.second && !loaded.second.timed ? second.cues : []),

    retimeSecond(was, moved) {
      if (!second || !loaded?.second || second.cues !== was) return;
      own2 ??= second;
      second = { ...second, cues: moved };
      timed = moved;
      loaded.second = { ...loaded.second, offsetMs: 0, timed: true, heard: true };
      syncSecond();
    },

    write(vid, lines, language) {
      const video = byId.get(vid)?.deref();
      if (loaded || !video?.isConnected) return;
      if (overlay?.video === video) return show(lines, language);
      if (!lines.length) return;
      drop();
      draw(video, lines, language);
    },

    async keep(vid, lines, language) {
      // It goes on in the language it is shown in.
      const by = translated;
      translated = null;
      const got = await this.load({ vid, cues: lines, label: t('ai.title'), language, id: 0 });
      if (by && got && !translated) {
        translated = by;
        show(lines, language);
        refresh();
      } else by?.stop();
      return got;
    },

    reopen() {
      closed = [];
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
        autoMs: 0,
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

    near: () => overlay?.near() ?? null,
    tell: () => refresh(),
    status,
    translate: (to) => translate(to),
    answer,
    original,
    offset,
    hide,
    clear,
    loadSecond,
    hideSecond,
    timing: async (c) => (await besideFirst(c)).score,

    offsetSecond(ms) {
      if (loaded?.second) loaded.second.offsetMs = Math.round(ms);
      return syncSecond();
    },

    clearSecond() {
      second = null;
      timed = [];
      if (loaded) loaded.second = null;
      globalThis.__tsdbAi?.alone();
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
