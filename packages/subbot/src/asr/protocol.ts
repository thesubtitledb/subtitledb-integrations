/**
 * What crosses the worker boundary, both ways, for the ASR and audio roles.
 *
 * One worker script serves both roles. The main thread posts `init` with the role,
 * then requests by id and reads answers by id. The audio worker hands its windows over;
 * the ASR worker gets copies (480 KB for 15 s), as one may be heard twice.
 */
import type { AudioCodec, EncodedChunk } from '../audio/codec.js';
import type { Segment } from '../cues.js';

export interface AsrOptions {
  language: string;
  translate: boolean;
  /** Encoder context for the window: `audioCtxFor` in models.ts. */
  audioCtx: number;
  tokenTimestamps: boolean;
  maxLen: number;
  singleSegment: boolean;
  /** The most characters to write. Past them the decoder is going round in circles. */
  maxChars: number;
  prompt?: string;
}

export type ToAsr =
  | {
      type: 'init';
      role: 'asr';
      wasmUrl: string;
      modelUrl: string;
      vadUrl: string | null;
      cacheName: string;
      /** Load the model now. Else the engine alone comes up, and `load` brings the model later. */
      load: boolean;
    }
  | { type: 'load' }
  | { type: 'transcribe'; id: number; pcm: Int16Array; t0: number; opts: AsrOptions }
  | { type: 'vad'; id: number; pcm: Int16Array; t0: number }
  | { type: 'detect'; id: number; pcm: Int16Array };

export type FromAsr =
  | { type: 'progress'; what: 'wasm' | 'model' | 'vad'; loaded: number; total: number }
  | { type: 'ready' }
  /** Whether the models are in the cache too: a worker started after this one finds them there. */
  | { type: 'stored'; kept: boolean }
  | { type: 'segment'; id: number; segment: Segment }
  /**
   * `cut`: the model went past `maxChars` or had no room for more, and its last whole line
   * ends there. At the start of the window when there is none.
   */
  | { type: 'done'; id: number; segments: Segment[]; lang: string; ms: number; cut?: number }
  /** Where the voice detector heard speech, in file time. Null without one. */
  | { type: 'spans'; id: number; spans: Array<[number, number]> | null }
  | { type: 'lang'; id: number; lang: string; p: number }
  | { type: 'error'; id?: number; message: string; code?: string };

/** How the audio worker is told where the bytes are. */
export type SourceSpec =
  | { kind: 'blob'; blob: Blob }
  | { kind: 'url'; url: string }
  | { kind: 'hls'; url: string }
  | { kind: 'dash'; url: string }
  | { kind: 'feed'; container: 'mp4' | 'ts' };

export type ToAudio =
  | { type: 'init'; role: 'audio'; source: SourceSpec; language?: string }
  | { type: 'read'; id: number; t0: number; t1: number }
  /** Nobody waits for that read any more. */
  | { type: 'cancel'; id: number }
  | { type: 'feed'; bytes: Uint8Array; init: boolean; start: number | null }
  | { type: 'trim'; keep: Array<[number, number]> };

export type FromAudio =
  | { type: 'opened'; duration: number; codec: AudioCodec; container: string; random: boolean }
  | { type: 'pcm'; id: number; t0: number; pcm: Int16Array }
  | { type: 'coverage'; spans: Array<[number, number]> }
  | { type: 'error'; id?: number; message: string; code?: string };

export type { AudioCodec, EncodedChunk };
