/**
 * Subtitles on a server: puts a file in time with its film, tells which film or episode a
 * video is, and writes subtitles from the sound. All of it with SubBot's engine, in threads
 * of Node, on what ffmpeg reads.
 */
import { identify as identifyWith } from './identify.js';
import { sync as syncWith } from './sync.js';
import { transcribe as transcribeWith } from './transcribe.js';
import type {
  Identified,
  IdentifyOptions,
  Synced,
  SyncOptions,
  Transcribed,
  TranscribeOptions,
} from './types.js';

export type * from './types.js';

/**
 * Puts a subtitle file in time with a film. `media` is a path or an address, `subtitle` too,
 * or the file's text.
 */
export const sync = (media: string, subtitle: string, options?: SyncOptions): Promise<Synced> =>
  syncWith(media, subtitle, options);

/** Tells which film or episode a file is, from what is said in it first. */
export const identify = (media: string, options?: IdentifyOptions): Promise<Identified> =>
  identifyWith(media, options);

/** Writes a subtitle file from what is said in a film. */
export const transcribe = (media: string, options?: TranscribeOptions): Promise<Transcribed> =>
  transcribeWith(media, options);
