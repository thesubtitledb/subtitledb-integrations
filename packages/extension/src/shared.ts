/**
 * What the popup and the content script pass each other, and the settings both read.
 */
import type { Cue, MediaHint } from '@subtitledb/core';
import type { FitVideo } from './fit.js';
import type { Season, Suggestion } from './titles.js';

export interface VideoInfo {
  /** Stable for the life of the frame's content script. */
  vid: number;
  width: number;
  height: number;
  /** 0 when that is not known, or it is `live`: a broadcast. */
  duration: number;
  live: boolean;
  currentTime: number;
  paused: boolean;
  /** Why this video cannot be listened to, or null when it can. */
  aiBlocked: string | null;
  /** The file name when the video is a plain file over http(s), for the match score. */
  file?: string;
}

export interface AiStart {
  vid: number;
  quality: 'fast' | 'balanced' | 'best';
  /** The language spoken in the video, or '' to detect it. */
  spoken: string;
  /** The viewer's languages: a corpus match is shown in the first one that has it. */
  languages: string[];
}

export type FindStart = Pick<AiStart, 'vid' | 'spoken' | 'languages'>;

/** For the bar on the video, which starts the same things: the popup's words and choices. */
export interface Setup extends AiStart {
  locale: string;
  words: Record<string, string>;
}

/** A film named by its sound. Its subtitle is on the video by then. */
export interface FoundTitle {
  name: string;
  hint: MediaHint;
}

export interface Said {
  at: number;
  text: string;
}

/** The lines the popup lists, which asks for them twice a second. */
export const lastSaid = (cues: ReadonlyArray<{ start: number; text: string }>): Said[] =>
  cues.slice(-60).map((c) => ({ at: Math.floor(c.start), text: c.text }));

/** What was written down so far. */
export interface Written {
  words: number;
  /** Its last lines, and the second each is said at. */
  said: Said[];
  language: string | null;
}

/** How AI transcription gets on, as far as that is known. */
export interface Pace {
  /** From where to where each model has written, in seconds: the small one, then the larger. */
  heard?: Array<Array<[number, number]>>;
  /** From the press to the first line, in ms. */
  firstMs?: number;
  /** Seconds of film for each second. */
  speed?: number;
}

/** `find`: it is only naming the film, not writing subtitles. */
export type AiStatus = { find?: boolean } & AiPhase;

/** There is no more to hear for now: the player has to `load` it, or be made to `play` first. */
export type Waits = 'load' | 'play' | 'watch' | null;

type AiPhase =
  | { phase: 'idle' }
  | {
      phase: 'loading';
      step: 'engine' | 'model' | 'audio';
      loaded: number;
      total: number;
      quality: AiStart['quality'];
      waits?: Waits;
    }
  | { phase: 'listening' }
  | ({ phase: 'live'; covered: number; duration: number } & Written & Pace)
  | { phase: 'paused' }
  | { phase: 'complete' }
  | ({
      phase: 'hearing';
      /** Seconds from the start, and the most that is listened to. */
      heard: number;
      limit: number;
      /** Lookups made, of how many at most. */
      asked: number;
      tries: number;
      doing: 'hear' | 'ask';
      /** The show it is of, while its episode is not known. */
      show?: string;
      /** It takes long, and the page says what it may be. */
      offers?: Suggestion[];
      /** The model is still on its way: bytes in, of how many. */
      model?: { loaded: number; total: number } | null;
      waits?: Waits;
    } & Written)
  /** The subtitle on screen is being put in time with the sound, and how that ended. */
  | { phase: 'syncing'; waits?: Waits }
  | { phase: 'synced'; ok: boolean; message: string }
  /** `checking`: it is on, and its later lines are still being compared. */
  | {
      phase: 'identified';
      title: FoundTitle | null;
      checking?: boolean;
      /** Only the show is known, and nothing is on: the viewer picks the episode. */
      pick?: boolean;
    }
  /** `late`: the start of the film was not there to be heard. `offers`: what it may be. */
  | { phase: 'unknown'; late?: boolean; offers?: Suggestion[] }
  /** What is on the video is put into another language, or a subtitle in that is looked for. */
  | {
      phase: 'translating';
      to: string;
      search: boolean;
      /** Bytes of the model, and lines, each of how many. */
      loaded: number;
      total: number;
      ready: boolean;
      done: number;
      count: number;
    }
  | { phase: 'translated'; to: string }
  | { phase: 'error'; message: string };

/** What the menu and the popup need for AI translation. */
export interface Translation {
  /** There are lines, or some are being written. */
  can: boolean;
  /** Their language, '' while that is not known. */
  from: string;
  /** The one they are shown in, when they are translated. */
  to: string | null;
  /** The one that is offered. */
  next: string;
  /** There is a subtitle in that language: that, or a translation? */
  question: { to: string; title: string } | null;
}

export interface Loaded {
  vid: number;
  label: string;
  language: string;
  /** Corpus id, or 0 for a file from disk. */
  id: number;
  count: number;
  offsetMs: number;
  /** By how much auto sync has moved it, before that offset. */
  autoMs: number;
  /** Hides both subtitles. */
  hidden: boolean;
  /** The title the file was found under; none for a file from disk. */
  hint?: MediaHint;
  second: Second | null;
  /** Auto sync put it in time. Moved by hand since, it is no longer said: see `inSync`. */
  synced?: boolean;
}

/** Auto sync has put what is on the video in time, and it is still there. */
export const inSync = (l: Loaded | null): boolean =>
  Boolean(l?.synced && !l.offsetMs && !l.second?.offsetMs && l.second?.timed !== false);

/** The second subtitle, drawn with the first. */
export interface Second {
  label: string;
  language: string;
  id: number;
  count: number;
  /** On top of the first one's offset, which moves both. */
  offsetMs: number;
  hidden: boolean;
  /** Its lines were found to begin with the first one's, so the timing can be trusted. */
  timed: boolean;
  /** Auto sync heard where it belongs by itself. */
  heard?: boolean;
}

export interface FrameScan {
  /** The bar was closed on its largest video. */
  closed: boolean;
  url: string;
  top: boolean;
  videos: VideoInfo[];
  hint: MediaHint;
  strength: number;
  /** Other names the page has for it, tried when the hint finds nothing. */
  also?: string[];
  loaded: Loaded | null;
}

export interface LoadRequest {
  vid: number;
  cues: Cue[];
  label: string;
  language: string;
  id: number;
  hint?: MediaHint;
}

/** A subtitle in the list under a title. */
export interface FileRow {
  id: number;
  /** What its version is called, as it was uploaded. */
  release: string;
  /** It also writes down what is heard beside the words. */
  sounds: boolean;
  /** The one that goes on when the title is picked, and it is right for the video. */
  best: boolean;
}

export type Counts = Record<string, Record<string, number>>;

/** What the page's scripts ask the background script for, and what each comes back with. */
export interface Asks {
  /** Puts the bar on the film in this frame: whether it is there. */
  /** What is under KEY_READY, made anew. */
  'tsdb-near': { ask: object; got: Omit<Setup, 'vid'> };
  'tsdb-film': { ask: object; got: boolean };
  /** Has a speech model on this device for the next time, when a run ended before it was kept. */
  'tsdb-model': { ask: { model: string }; got: boolean };
  /** Whether that is on this device already. */
  'tsdb-has-model': { ask: { model: string }; got: boolean };
  /** Has the models to translate with on this device. */
  'tsdb-translator': { ask: { from: string; to: string }; got: boolean };
  /** Nothing but to keep the background page. See carry.ts. */
  'tsdb-awake': { ask: object; got: boolean };
  'tsdb-titles': { ask: { q: string }; got: Suggestion[] };
  /** What the tab is called, for a player in a frame of it. */
  'tsdb-tab': { ask: object; got: { title: string; host: string } };
  'tsdb-seasons': { ask: { imdb: string }; got: Season[] };
  /** The picture's bytes in base64: a message is JSON. */
  'tsdb-poster': { ask: { path: string }; got: string };
  /** How many subtitles each title that a search finds has, by its id and the language. */
  'tsdb-counts': { ask: { q: string }; got: Counts };
  /** The subtitles of a title, the one that fits best first. */
  'tsdb-files': { ask: { hint: MediaHint; language: string; video: FitVideo }; got: FileRow[] };
  /** The file that fits best, or null when there is none in this language. */
  'tsdb-subtitle': {
    /** `skip`: so many of the best were not it. `id`: that one and no other. */
    ask: {
      hint: MediaHint;
      language: string;
      video: FitVideo;
      skip?: number;
      sure?: boolean;
      id?: number;
    };
    got: (Omit<LoadRequest, 'vid'> & { name?: string }) | null;
  };
}

/** Asks the background script. Throws when it could not. */
export async function ask<K extends keyof Asks>(
  type: K,
  more: Asks[K]['ask'],
): Promise<Asks[K]['got']> {
  const got = (await chrome.runtime.sendMessage({ ...more, type })) as {
    ok: Asks[K]['got'];
  } | null;
  if (!got) throw new Error(`no answer to ${type}`);
  return got.ok;
}

/** One that never comes is told of too: a script may be stopped at any time, and a frame hang. */
export const within = <T>(answer: Promise<T>, secs: number): Promise<T> =>
  Promise.race([
    answer,
    new Promise<never>((_, fail) => setTimeout(fail, secs * 1000, new Error('no answer'))),
  ]);

export type SecondRequest = Pick<LoadRequest, 'vid' | 'cues' | 'label' | 'language' | 'id'>;

export const FONTS = ['system', 'serif', 'rounded', 'mono'] as const;
export const WEIGHTS = [400, 500, 700] as const;
export const EDGES = ['none', 'outline', 'shadow', 'raised', 'depressed'] as const;
export type Font = (typeof FONTS)[number];
export type Weight = (typeof WEIGHTS)[number];
export type Edge = (typeof EDGES)[number];

export interface Style {
  /** Text height as a percentage of the video's height. */
  size: number;
  /** Distance of the last line from the bottom, as a percentage of the video's height. */
  bottom: number;
  /** Opacity of the box behind the text, 0 to 1. */
  box: number;
  color: string;
  font: Font;
  weight: Weight;
  edge: Edge;
  /** Colour of the box behind the text. */
  boxColor: string;
}

export const DEFAULT_STYLE: Style = {
  size: 4.6,
  bottom: 8,
  box: 0.8,
  color: '#ffffff',
  font: 'system',
  weight: 500,
  edge: 'shadow',
  boxColor: '#000000',
};

/** The one-tap looks on the style page, after the Subtitles & Captioning styles. */
export const PRESETS = {
  classic: DEFAULT_STYLE,
  large: { ...DEFAULT_STYLE, size: 6.4, weight: 700 },
  outline: { ...DEFAULT_STYLE, box: 0, edge: 'outline', weight: 700 },
  clear: { ...DEFAULT_STYLE, box: 0, edge: 'shadow' },
  yellow: { ...DEFAULT_STYLE, box: 0, edge: 'outline', color: '#ffd60a', weight: 700 },
} as const satisfies Record<string, Style>;
export type Preset = keyof typeof PRESETS;

export const TEXT_COLORS = ['#ffffff', '#ffd60a', '#64d2ff', '#30d158', '#ff9f0a', '#ff6482'];
export const BOX_COLORS = ['#000000', '#1c1c1e', '#0b1f4d', '#3b0a2a'];

export const STYLE_LIMITS = {
  size: [2.5, 9],
  bottom: [2, 40],
  box: [0, 1],
} as const;

const HEX = /^#[0-9a-f]{6}$/i;

export function readStyle(raw: unknown): Style {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof Style, unknown>>;
  const clamp = (k: keyof typeof STYLE_LIMITS) => {
    const v = Number(r[k]);
    const [lo, hi] = STYLE_LIMITS[k];
    return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : DEFAULT_STYLE[k];
  };
  const pick = <T>(list: readonly T[], v: unknown, d: T) => (list.includes(v as T) ? (v as T) : d);
  return {
    size: clamp('size'),
    bottom: clamp('bottom'),
    box: clamp('box'),
    color: typeof r.color === 'string' && HEX.test(r.color) ? r.color : DEFAULT_STYLE.color,
    font: pick(FONTS, r.font, DEFAULT_STYLE.font),
    weight: pick(WEIGHTS, Number(r.weight), DEFAULT_STYLE.weight),
    edge: pick(EDGES, r.edge, DEFAULT_STYLE.edge),
    boxColor:
      typeof r.boxColor === 'string' && HEX.test(r.boxColor) ? r.boxColor : DEFAULT_STYLE.boxColor,
  };
}

export const PLACES = ['below', 'above', 'top'] as const;
export type Place = (typeof PLACES)[number];

/** The second subtitle: whether there is one, and how it differs from the first. */
export interface Dual {
  /** Corpus code of the language shown second, or '' for one subtitle only. */
  lang: string;
  /** Against the first subtitle, or at the top of the video. */
  place: Place;
  /** Text height as a share of the first one's. */
  size: number;
  color: string;
  /** Blurred until pointed at or paused, for listening before reading. */
  blur: boolean;
}

export const DEFAULT_DUAL: Dual = {
  lang: '',
  place: 'below',
  size: 0.85,
  color: '#ffd60a',
  blur: false,
};

export function readDual(raw: unknown): Dual {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof Dual, unknown>>;
  const size = Number(r.size);
  return {
    lang: typeof r.lang === 'string' && /^[a-z]{2,3}$/.test(r.lang) ? r.lang : '',
    place: PLACES.includes(r.place as Place) ? (r.place as Place) : DEFAULT_DUAL.place,
    size: size ? Math.min(1.2, Math.max(0.5, size)) : DEFAULT_DUAL.size,
    color: typeof r.color === 'string' && HEX.test(r.color) ? r.color : DEFAULT_DUAL.color,
    blur: r.blur === true,
  };
}

/** The second subtitle's colour, kept apart from the first's: the colour tells them apart. */
export function secondColor(style: Style, dual: Dual): string {
  if (dual.color !== style.color) return dual.color;
  return style.color === DEFAULT_STYLE.color ? DEFAULT_DUAL.color : DEFAULT_STYLE.color;
}

/** The preset a style is, or null when it has been changed from all of them. */
export function presetOf(s: Style): Preset | null {
  for (const [k, p] of Object.entries(PRESETS)) {
    if ((Object.keys(p) as (keyof Style)[]).every((f) => p[f] === s[f])) return k as Preset;
  }
  return null;
}

export const THEMES = ['dark', 'light', 'auto'] as const;
export type Theme = (typeof THEMES)[number];

export interface Settings {
  theme: Theme;
  /** Interface language, a folder name under _locales, or '' for the browser's. */
  ui: string;
  /** Hearing-impaired text: kept, or taken out of every line. */
  hi: 'show' | 'remove';
  /** The control bar over the video. */
  bar: boolean;
  /** For AI transcription: the model, and the language spoken, or '' to detect it. */
  quality: AiStart['quality'];
  spoken: string;
  /** Kept for later: nothing reads these two yet. */
  diagnostics: boolean;
  helpTranslate: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: 'dark',
  ui: '',
  hi: 'show',
  bar: true,
  quality: 'balanced',
  spoken: '',
  diagnostics: true,
  helpTranslate: true,
};

export function readSettings(raw: unknown): Settings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof Settings, unknown>>;
  return {
    theme: THEMES.includes(r.theme as Theme) ? (r.theme as Theme) : DEFAULT_SETTINGS.theme,
    ui: typeof r.ui === 'string' && /^[a-z]{2}(_[A-Z]{2})?$/.test(r.ui) ? r.ui : '',
    hi: r.hi === 'remove' ? 'remove' : 'show',
    bar: r.bar !== false,
    quality: r.quality === 'fast' || r.quality === 'best' ? r.quality : 'balanced',
    spoken: typeof r.spoken === 'string' && /^[a-z]{0,3}$/.test(r.spoken) ? r.spoken : '',
    diagnostics: r.diagnostics !== false,
    helpTranslate: r.helpTranslate !== false,
  };
}

/**
 * For every script put in a page: at once, not when all of the page is there. One ad that never
 * ends loading would keep the popup and the bar waiting for as long.
 */
export const NOW = { injectImmediately: true } as const;

/** Where the speech models are kept, once for all sites. */
export const MODEL_CACHE = 'tsdb-subbot';

/** chrome.storage.sync keys. */
/** In storage.local: the background of saved styles is as dark as the new one's. */
export const KEY_DARKER = 'darker';
export const KEY_STYLE = 'style';
export const KEY_LANG = 'lang';
/** What was last translated into. */
export const KEY_TO = 'translate';

/** Languages offered before a title says which it has. Corpus codes. */
export const COMMON = [
  'en',
  'es',
  'ea',
  'fr',
  'de',
  'it',
  'pt',
  'pb',
  'nl',
  'pl',
  'ru',
  'tr',
  'ar',
  'he',
  'el',
  'sv',
  'no',
  'da',
  'fi',
  'cs',
  'hu',
  'ro',
  'bg',
  'hr',
  'sr',
  'uk',
  'zh',
  'zt',
  'ja',
  'ko',
  'vi',
  'th',
  'id',
  'ms',
  'hi',
  'fa',
];

/** On this device: what the bar needs to know, ready to be read by a page. */
export const KEY_READY = 'ready';
export interface Ready {
  version: string;
  setup: Omit<Setup, 'vid'>;
}
export const KEY_SETTINGS = 'settings';
export const KEY_DUAL = 'dual';

export const COLOR_NAMES: Record<string, string> = {
  '#ffffff': 'color.white',
  '#ffd60a': 'color.yellow',
  '#64d2ff': 'color.cyan',
  '#30d158': 'color.green',
  '#ff9f0a': 'color.orange',
  '#ff6482': 'color.pink',
  '#000000': 'color.black',
  '#1c1c1e': 'color.graphite',
  '#0b1f4d': 'color.navy',
  '#3b0a2a': 'color.plum',
};
