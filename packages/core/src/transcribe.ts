/**
 * On-device transcription: the config surface, the engine contract, and the synthetic
 * candidate that stands in for a subtitle the corpus does not have.
 *
 * Core stays engine-agnostic. It knows how to *offer* a transcription (a synthetic
 * candidate in the picker) and how to *ask for one* (call the injected `transcriber`
 * when that candidate is selected), and nothing about whisper or WASM. The engine is
 * loaded lazily, so no model downloads until a viewer actually clicks the row. See
 * the CDN loader for the wiring. The engine is SubBot (`@subtitledb/subbot`).
 */
import type { Candidate } from './match.js';
import type { BundleSubtitle, SpeechCue } from './types.js';

/**
 * When the transcription row is offered.
 *
 *   'no-match'  the corpus returned nothing renderable for this title. The default:
 *               the fallback exists for exactly the "no key, no account, and still no
 *               captions" case.
 *   'always'    offered alongside whatever the corpus found.
 *   'off'       never. Same as leaving `transcribe` unset; here so a config object can
 *               disable it without being rewritten to a boolean.
 */
export type TranscribeWhen = 'no-match' | 'always' | 'off';
export type TranscribeEngine = 'subbot';
export type TranscribeTask = 'transcribe' | 'translate';
export type TranscribeDevice = 'auto' | 'webgpu' | 'wasm';
/**
 * How much of the device to spend.
 *
 *   'fast'      the small model only. Fewest bytes and cores; the first cue soonest.
 *   'balanced'  the small model keeps up with playback and a bigger one re-does every
 *               window behind it, or takes its place where cores are few. The default.
 *   'best'      the base model live and the small (264 MB) model behind it.
 */
export type TranscribeQuality = 'fast' | 'balanced' | 'best';

/** Progress for the one-time engine fetch, model download, and the run itself. */
export interface TranscribeProgress {
  phase: 'engine' | 'model' | 'transcribe';
  loaded: number;
  total: number;
}

/**
 * The corpus file shown in place of the transcription. `matched_sub_id` is the file in
 * the spoken language that held the words; `sub_id` is the one shown, the same file or
 * the viewer's language lined up against it.
 */
export interface Identified {
  sub_id: number;
  /** Of the film, or of the show, whose `name` it is. */
  imdb_id: string;
  name?: string;
  /** Both 0 for a film, and for a show of which only that is known: see `show`. */
  season: number;
  episode: number;
  /** The shown file's language, as the corpus stores it. */
  lang: string;
  /** Milliseconds added to every cue of the shown file. */
  shift_ms: number;
  matched_sub_id: number;
  /** It is a show, and which episode is not known: its file is filed under more than one. */
  show?: true;
}

/** A corpus file ready to show, as WebVTT already shifted. */
export interface IdentifiedText {
  text: string;
  format: 'vtt';
  identified: Identified;
  /**
   * The matched spoken-language file, shifted onto the video. SubBot checks the
   * words it hears next against it before showing `text`; without it, `text` is
   * shown on the lookup's word.
   */
  reference?: SpeechCue[];
}

/** What the engine is doing, for a page that shows it. */
export type TranscribeState =
  | { state: 'warm'; model: boolean }
  | { state: 'loading'; step: 'engine' | 'model' | 'audio'; loaded: number; total: number }
  | { state: 'listening' }
  /**
   * `covered` is seconds. `heard` is which ones, as `[from, to]` pairs in order, and then
   * those the bigger model has been over as well. One list alone: that takes no part here.
   */
  | {
      state: 'live';
      covered: number;
      heard: Array<Array<[number, number]>>;
      duration: number;
      language: string | null;
    }
  /** The viewer turned captions off in the browser's menu; picking the row again resumes. */
  | { state: 'paused' }
  | { state: 'complete'; cues: number }
  | { state: 'identified'; identified: Identified }
  | { state: 'error'; error: Error };

/**
 * Opt-in, on-device speech-to-text. Off by default, and `true` means every default.
 *
 * The invariant that makes this safe to leave on: no model downloads until a viewer
 * selects the transcription row. Offering it costs a placeholder in a menu and, where
 * the engine supports it, a warm-up that compiles the engine and loads a model this
 * device already has; the download itself waits for the select.
 */
export interface TranscribeOptions {
  when?: TranscribeWhen;
  engine?: TranscribeEngine;
  /**
   * A whisper.cpp model name (`tiny.en-q8_0`, `base-q8_0`, ...) or a URL to a ggml
   * file. Runs as the only tier. Default `auto`: the models `quality` names.
   */
  model?: string;
  quality?: TranscribeQuality;
  /** `translate` targets English only, whatever the audio language. */
  task?: TranscribeTask;
  device?: TranscribeDevice;
  /** The audio's language, or `auto` (the default) to detect it all through the film. */
  language?: string;
  /**
   * Where to read the audio from, when the media element's own source is not readable
   * from this page. The audio is fetched and decoded, which needs same-origin or
   * CORS-enabled bytes; a `<video>` happily plays a cross-origin source that a `fetch`
   * cannot read (archive.org's `/download/` redirects to a node that drops the CORS
   * header is the case this exists for). Point this at a CORS-readable copy of the same
   * audio and playback keeps its own URL. Defaults to the element's `currentSrc`.
   */
  source?: string;
  /** Where the models are fetched from, a directory with their files. Default: HuggingFace. */
  models?: string;
  /**
   * The small pill on the video: what SubBot is doing, with a progress ring and the
   * percentage, and an x to hide it. Default on; `false` turns it off.
   */
  status?: boolean;
  /**
   * Look the first lines up in the corpus and, on a match, show that file instead of
   * the transcription, lined up with the video: in the viewer's language when the
   * corpus has it, else in the spoken one. Default on; `false` keeps the
   * transcription.
   */
  identify?: boolean;
  onProgress?: (p: TranscribeProgress) => void;
  onState?: (s: TranscribeState) => void;
}

/** A {@link TranscribeOptions} with every default filled in. */
export interface ResolvedTranscribe {
  when: TranscribeWhen;
  engine: TranscribeEngine;
  model: string;
  quality: TranscribeQuality;
  task: TranscribeTask;
  device: TranscribeDevice;
  language: string;
  /** A CORS-readable override for the audio source. Absent means read the element. */
  source?: string;
  models?: string;
  status?: boolean;
  identify?: boolean;
  onState?: (s: TranscribeState) => void;
}

/**
 * What the engine is handed when a synthetic candidate is selected.
 *
 * `media` is the playing element, the source of the audio. Typed as the DOM media
 * element because that is what every adapter already holds; the engine reads its
 * current source, or captures it directly, and returns WebVTT. `player` is the player
 * object when the adapter has one (hls.js, dash.js, Shaka): a streaming player knows
 * the manifest its element does not.
 */
export interface TranscribeRequest {
  media: HTMLMediaElement;
  player?: unknown;
  config: ResolvedTranscribe;
  signal?: AbortSignal;
  onProgress?: (p: TranscribeProgress) => void;
  /**
   * Set by the session unless `identify` is off: the corpus file for these lines, or
   * null. `lang` is the spoken language. On a file the engine stops and returns it.
   */
  identify?: (lang: string, cues: SpeechCue[]) => Promise<IdentifiedText | null>;
  /**
   * Called after the file was returned, when the viewer changes to another soundtrack: the
   * lines are not of that one. While it still runs, the engine sees to that itself.
   */
  again?: () => void;
}

/**
 * The engine, injected rather than imported so core carries none of its weight.
 *
 * The CDN loader wires this to a function that loads the engine lazily; a page
 * bundling its own engine passes one directly.
 * Returns WebVTT text, which rides the same blob-URL path as a fetched subtitle.
 *
 * `warm`, when the engine has one, is called each time the row is offered or sure to
 * be, so the engine can be ready before the click. It must not download a model: the
 * row being on screen is not a request for one.
 */
export type Transcriber = ((
  req: TranscribeRequest,
) => Promise<{ text: string; format: 'vtt'; identified?: Identified }>) & {
  warm?: (config: ResolvedTranscribe) => void;
};

/** Extra context for {@link SubtitleSession.load}, only read for a synthetic candidate. */
export interface LoadContext {
  /** The media element whose audio a synthetic candidate transcribes. */
  media?: HTMLMediaElement | null;
  /** The player object driving it, when there is one. */
  player?: unknown;
  /** The transcription is of a soundtrack the viewer has left: load it again. */
  again?: () => void;
}

/** `auto` means the models `quality` picks. */
export const DEFAULT_MODELS: Record<TranscribeEngine, string> = {
  subbot: 'auto',
};

/**
 * The sentinel id every synthetic candidate carries. Negative so it can never collide
 * with a real subtitle id, and stable so the session can cache one transcription per
 * title the same way it caches a download.
 */
export const SYNTHETIC_ID = -1;

/**
 * Normalise the public `transcribe` option into a config with defaults, or null when
 * transcription is off. `false`, `undefined` and `{ when: 'off' }` are all off.
 */
export function resolveTranscribe(
  opt: boolean | TranscribeOptions | undefined,
): ResolvedTranscribe | null {
  if (!opt) return null;
  const o: TranscribeOptions = opt === true ? {} : opt;
  const when = o.when ?? 'no-match';
  if (when === 'off') return null;
  const engine = o.engine ?? 'subbot';
  return {
    when,
    engine,
    model: o.model ?? DEFAULT_MODELS[engine],
    quality: o.quality ?? 'balanced',
    task: o.task ?? 'transcribe',
    device: o.device ?? 'auto',
    language: o.language ?? 'auto',
    ...(o.source ? { source: o.source } : {}),
    ...(o.models ? { models: o.models } : {}),
    ...(o.status === false ? { status: false } : {}),
    ...(o.identify === false ? { identify: false } : {}),
    ...(o.onState ? { onState: o.onState } : {}),
  };
}

/**
 * Build the placeholder candidate. It looks enough like a `BundleSubtitle` to flow
 * through the pickers and the blob-URL injection unchanged, but carries no
 * `download_url`, so a stray attempt to fetch it would fail loudly rather than hit a
 * wrong host.
 */
export function syntheticCandidate(language: string): Candidate {
  const subtitle: BundleSubtitle = {
    id: SYNTHETIC_ID,
    // Players hand it to the browser, which knows no language called `auto`.
    language: language === 'auto' ? 'und' : language,
    format: 'vtt',
    season: null,
    episode: null,
    cues: 0,
    duration_s: 0,
    bytes: 0,
    encoding: 'utf-8',
    release_name: '',
    uploader: '',
    hearing_impaired: false,
    fps: null,
    added_at: null,
    download_url: '',
  };
  return {
    subtitle,
    score: Number.NEGATIVE_INFINITY,
    reason: 'on-device transcription',
    synthetic: true,
  };
}

/**
 * Candidates in the order a captions menu lists them: the transcription row first,
 * then the corpus files as ranked. A menu shows the first `maxTracks`, and last in the
 * list the row fell off the end for a title with that many files.
 */
export function menuOrder(candidates: Candidate[]): Candidate[] {
  return [...candidates.filter((c) => c.synthetic), ...candidates.filter((c) => !c.synthetic)];
}
