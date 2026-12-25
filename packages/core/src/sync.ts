/**
 * Auto sync: the option, the result and the engine contract.
 *
 * A subtitle file made for another release of a film is seconds off, runs at another
 * speed, or slips where a scene was cut. The engine finds out where the file belongs and
 * core moves it. As with transcription, core stays free of the engine: it is injected,
 * and the CDN loader wires it in lazily. The engine is `@subtitledb/autosync`.
 */

import type { LoadedSubtitle } from './session.js';

/** A subtitle file, as a page has one: a URL, its text, a File, or the `<track>` that shows it. */
export type SubtitleFile = string | Blob | HTMLTrackElement;

export interface SyncOptions {
  /**
   * A subtitle of the same film, in any language, that is known to be on time. The file is
   * then compared with that one, and nothing is listened to or downloaded for it.
   */
  reference?: SubtitleFile | undefined;
  /** Where to read the sound from when the player's own address cannot be read. As for `transcribe`. */
  source?: string | undefined;
  /** Called with the result for every subtitle, also when nothing was moved. */
  onSync?: ((result: SyncResult, subtitle: LoadedSubtitle) => void) | undefined;
}

/**
 *   'moved'       the file was off, and `text` is in time with the film.
 *   'on-time'     it was right already. Left alone.
 *   'unsure'      not enough to go by: little speech, or lines that say other things. Left alone.
 *   'other-film'  its lines fit nowhere on this film. Left alone.
 *   'failed'      the sound could not be read, or the file could not. `error` says why.
 */
export type SyncStatus = 'moved' | 'on-time' | 'unsure' | 'other-film' | 'failed';

/** A line at `t` milliseconds of the file belongs at `rate * t + offsetMs` of the film. */
export interface SyncResult {
  status: SyncStatus;
  /** The file, moved when `status` says so and otherwise as it came. Empty when it cannot be read. */
  text: string;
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
  /** What the file was compared with. A file put in time before is a reference for the next. */
  by: 'speech' | 'reference';
  /** Seconds of the film's sound that were listened to. */
  heard: number;
  error?: Error;
}

export interface SyncRequest {
  media: HTMLMediaElement;
  /** The player object, when there is one: it knows the address its element does not. */
  player?: unknown;
  text: string;
  /** What `text` is: srt, vtt, ass or ssa. */
  format: string;
  config: SyncOptions;
  signal?: AbortSignal;
  /**
   * Called at most once with the moved lines when their place is sure, while the rest of the
   * film is still checked for cuts. The result has the last word, also when that takes it back.
   */
  early?: (text: string) => void;
}

/** The engine. It answers `failed` rather than throwing, and throws only when aborted. */
export type Syncer = (req: SyncRequest) => Promise<SyncResult>;

/** A result: of a file that stays as it came, but for what `more` says. */
export function syncResult(
  status: SyncStatus,
  { text, format }: Pick<SyncResult, 'text' | 'format'>,
  more: Partial<SyncResult> = {},
): SyncResult {
  return {
    status,
    text,
    format,
    offsetMs: 0,
    rate: 1,
    confidence: 0,
    by: 'speech',
    heard: 0,
    ...more,
  };
}

/** The result for a file that could not be compared with the film. */
export function syncFailed(file: Pick<SyncResult, 'text' | 'format'>, error: unknown): SyncResult {
  return syncResult('failed', file, {
    error: error instanceof Error ? error : new Error(String(error)),
  });
}

/** A subtitle that an adapter has given to its player, for `session.sync`. */
export interface OnScreen {
  /** As it was loaded. */
  readonly file: LoadedSubtitle;
  /** As the player has it. */
  now: LoadedSubtitle;
  /**
   * Gives the player the lines of `now`. The subtitle stays on or off, as the viewer has it.
   * False when the player did not take them.
   */
  put(): unknown;
  /** Its lines have changed for good. */
  changed(): void;
  /** The player loads its film again for other lines: it gets the last ones only. */
  readonly reloads?: true | undefined;
  /** The comparison with the film. */
  run?: SyncRun | undefined;
}

export interface SyncRun {
  /** The source of the film that was. */
  src: string;
  result: Promise<SyncResult>;
  /** It came to nothing: asked again, it is done again. */
  again?: true;
}

/** The normalised `sync` option, or null when it is off. */
export function resolveSync(opt: boolean | SyncOptions | undefined): SyncOptions | null {
  if (!opt) return null;
  return opt === true ? {} : opt;
}
