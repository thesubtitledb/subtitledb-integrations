/** What the functions take and answer. */

/**
 * Speech models. Each comes from HuggingFace the first time it is used and is kept.
 *
 *   'tiny'      Whisper tiny, 44 MB, 99 languages
 *   'base'      Whisper base, 82 MB, 99 languages
 *   'small'     Whisper small, 264 MB, 99 languages
 *   'parakeet'  NVIDIA Parakeet, 90 MB, English alone
 */
export type Model = 'tiny' | 'base' | 'small' | 'parakeet';

export interface SyncOptions {
  /** The language of the soundtrack to go by, `en` say, where there are several. */
  language?: string;
  signal?: AbortSignal;
}

export interface ModelOptions extends SyncOptions {
  /** `base` unless it says otherwise. */
  model?: Model;
  /** The folder models are kept in: `$SUBTITLEDB_MODELS`, or `subtitledb` in your cache folder. */
  models?: string;
  /** How many cores to use: half of them, and four at most. */
  workers?: number;
  /** Called while a model comes in, with bytes. */
  onDownload?: (loaded: number, total: number) => void;
}

export interface IdentifyOptions extends ModelOptions {
  /**
   * A SubtitleDB API key, or `$SUBTITLEDB_KEY`. It works without one, for a thousand films an
   * hour. With one it is 100,000 a day.
   */
  key?: string;
}

export interface TranscribeOptions extends ModelOptions {
  /** `srt` unless it says otherwise. */
  format?: 'srt' | 'vtt';
  /** Called after each window, with seconds of the film. */
  onProgress?: (done: number, total: number) => void;
}

/**
 *   'moved'       the file was off, and `text` is in time with the film.
 *   'on-time'     it is within 0.3 seconds already.
 *   'unsure'      too little speech or too few lines to tell.
 *   'other-film'  its lines do not go with what is said in this film.
 *   'failed'      the film or the file could not be read. `error` says why.
 */
export type SyncStatus = 'moved' | 'on-time' | 'unsure' | 'other-film' | 'failed';

/** A line at `t` milliseconds of the file belongs at `rate * t + offsetMs` of the film. */
export interface Synced {
  status: SyncStatus;
  /** The file, moved when `status` says so and otherwise as it came. */
  text: string;
  /** What to write `text` with to have every other byte of the file as it was. */
  encoding: 'utf8' | 'latin1';
  /** srt, vtt, ass or ssa. */
  format: string;
  offsetMs: number;
  /** 1, or for a file made at another speed what its times are multiplied by. */
  rate: number;
  /** Only where scenes were cut or added: the offset in force from `fromMs` of the film on. */
  parts?: Array<{ fromMs: number; offsetMs: number }>;
  /** Lines that were taken out: those of a scene that this film does not have. */
  removed?: number;
  /** How likely it is that this is right, from 0 to 1. Files are moved from 0.95 on. */
  confidence: number;
  /** Seconds of the film that were listened to. */
  heard: number;
  error?: Error;
}

/**
 *   'found'    the title, and season and episode for a series.
 *   'unknown'  no file in SubtitleDB begins with what is said here.
 *   'failed'   the film could not be read. `error` says why.
 */
export type IdentifyStatus = 'found' | 'unknown' | 'failed';

export interface Identified {
  status: IdentifyStatus;
  /** Of the film, or of the series. */
  imdbId: string | null;
  tmdbId: number | null;
  title: string | null;
  year: number | null;
  /** Null for a film. */
  season: number | null;
  episode: number | null;
  /** The language that is spoken, `en` say. */
  lang: string | null;
  /** How far into the film it had to listen, in seconds. */
  heard: number;
  error?: Error;
}

/**
 *   'done'    `text` is the subtitle file.
 *   'silent'  nobody speaks, and `text` is empty.
 *   'failed'  the film could not be read. `error` says why.
 */
export type TranscribeStatus = 'done' | 'silent' | 'failed';

export interface Transcribed {
  status: TranscribeStatus;
  text: string;
  format: 'srt' | 'vtt';
  /** The language most of the film is in, `en` say. */
  lang: string | null;
  error?: Error;
}
