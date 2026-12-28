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
import { canCapture } from './capture.js';
import { together } from './cues.js';
import { fileName } from './fit.js';
import { type Found, pageHint } from './hint.js';
import { Overlay } from './overlay.js';
import {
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
  STYLE_LIMITS,
  type Style,
  type VideoInfo,
} from './shared.js';

export interface ContentApi {
  scan(): FrameScan;
  load(req: LoadRequest): Promise<Loaded | null>;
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
      settings = readSettings(changes[KEY_SETTINGS].newValue);
      overlay?.setRemoveHi(settings.hi === 'remove');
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

  const clear = () => {
    overlay?.destroy();
    overlay = null;
    loaded = null;
    second = null;
    cues = [];
    timed = [];
  };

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
          duration: Number.isFinite(v.duration) ? v.duration : 0,
          currentTime: v.currentTime,
          paused: v.paused,
          aiBlocked: unreadable(v),
          sound: !unreadable(v) || (v.readyState > 0 && canCapture(v)),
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
        ...(found.site ? { site: found.site } : {}),
        loaded: state(),
      };
    },

    async load(req) {
      const video = byId.get(req.vid)?.deref();
      if (!video?.isConnected) return null;
      globalThis.__tsdbAi?.stop();
      // An ad or the next video took its place.
      if (!state()) clear();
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
      clear();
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
      overlay = new Overlay(video, req.cues, {
        style,
        dual,
        language: req.language,
        removeHi: settings.hi === 'remove',
        bar: settings.bar ? req.bar : null,
        rtl: req.rtl,
        actions: {
          shift: (d) => offset((loaded?.offsetMs ?? 0) + d),
          size: resize,
          hide: () => hide(!loaded?.hidden),
          remove: clear,
          swap,
          hideSecond: () => hideSecond(!loaded?.second?.hidden),
          // Netflix's player stops with an error when its video is seeked from outside.
          ...(/(^|\.)netflix\.com$/.test(location.hostname)
            ? {}
            : { repeat: () => overlay?.repeat() }),
        },
      });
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

/** Every <video> in the document, including inside open shadow roots. */
function findVideos(root: Document | ShadowRoot): HTMLVideoElement[] {
  const out = Array.from(root.querySelectorAll('video'));
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const sr = (n as Element).shadowRoot;
    if (sr) out.push(...findVideos(sr));
  }
  return out;
}
