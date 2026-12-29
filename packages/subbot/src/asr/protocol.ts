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
      /** Null: only the voice detector is wanted. */
      modelUrl: string | null;
      cacheName: string;
      /** Load the model now. Else the engine alone comes up, and `load` brings the model later. */
      load: boolean;
    }
  | { type: 'load' }
  /** The window that `transcribe` is about to bring: listened to while the model comes in. */
  | { type: 'hear'; pcm: Int16Array; t0: number; audioCtx: number }
  | { type: 'transcribe'; id: number; pcm: Int16Array; t0: number; opts: AsrOptions }
  /** Nobody waits for that one any more. It is answered by the error `aborted`, if in time. */
  | { type: 'cancel'; id: number }
  | { type: 'vad'; id: number; pcm: Int16Array; t0: number };

export type FromAsr =
  | { type: 'progress'; what: 'wasm' | 'model'; loaded: number; total: number }
  /** `vad` is answered from here on, with the model still on its way. */
  | { type: 'listening' }
  /** And `transcribe`, with the commonest words alone: enough for most of what English says. */
  | { type: 'early' }
  | { type: 'ready' }
  /** Whether the models are in the cache too: a worker started after this one finds them there. */
  | { type: 'stored'; kept: boolean }
  /**
   * `cut`: the model went past `maxChars` or had no room for more, and its last whole line
   * ends there. At the start of the window when there is none. `early`: words were still to
   * come, and one of those may have been said.
   */
  | {
      type: 'done';
      id: number;
      segments: Segment[];
      lang: string;
      /** Where it sounds more like another language: which, and how many times likelier. */
      likely?: [string, number];
      ms: number;
      cut?: number;
      early?: boolean;
    }
  /** Where the voice detector heard speech, in file time. Null without one. */
  | { type: 'spans'; id: number; spans: Array<[number, number]> }
  | { type: 'error'; id?: number; message: string; code?: string };

/** A soundtrack, by what a player or a stream says of it. */
export interface Sound {
  name?: string | undefined;
  lang?: string | undefined;
  /** What it is for, `commentary` say. */
  role?: string | undefined;
}

/** How the audio worker is told where the bytes are. */
export type SourceSpec = (
  | { kind: 'blob'; blob: Blob }
  | { kind: 'url'; url: string }
  | { kind: 'hls'; url: string }
  | { kind: 'dash'; url: string }
  /**
   * What a player gives its MediaSource, as `Piece`s that come over this port. `live`: it is a
   * broadcast, of which only what is still to be heard is kept.
   */
  | { kind: 'fed'; port: MessagePort; live?: boolean }
) & {
  /** Only some of it is wanted: a host that can only send all of a film is an error. */
  parts?: boolean;
  /** Which soundtrack, where it has several. Its default one when none is like this. */
  sound?: Sound | undefined;
};

/** What a request is for: a playlist or a manifest, a key it names, or the media. */
export type Wanted = 'list' | 'key' | 'media';

/** What a request came to. */
export interface Answer {
  status: number;
  headers?: Record<string, string>;
  /** Where it was found, after any redirect. */
  url?: string;
  body: ArrayBuffer | string;
}

export type ToAudio =
  /**
   * With `ask` the page makes the requests: `fetch` below, answered by `fetched`. `first`: what
   * the page may not have the worker asks for itself.
   */
  | { type: 'init'; role: 'audio'; source: SourceSpec; ask?: boolean | 'first' }
  /** `whole`: about that much from about there, in the pieces the film is fetched in. */
  | { type: 'read'; id: number; t0: number; t1: number; whole?: boolean }
  /** Nobody waits for that read any more. */
  | { type: 'cancel'; id: number }
  | { type: 'fetched'; n: number; answer: Answer }
  | { type: 'fetched'; n: number; answer: null; message: string }
  | { type: 'trim'; keep: Array<[number, number]> };

export type FromAudio =
  /** `sound`: which soundtrack it reads, to tell one from another. */
  | { type: 'opened'; duration: number; codec: AudioCodec; container: string; sound: string }
  /** Which parts of the film a player has been given so far, where it is the one that feeds it. */
  | { type: 'has'; spans: Array<[number, number]> }
  /** `duration`: of the film, as far as is known by now. */
  | { type: 'pcm'; id: number; t0: number; pcm: Int16Array; duration: number }
  /** `[start, end)` of `url`, or all of it. */
  | { type: 'fetch'; n: number; url: string; range: [number, number] | null; what: Wanted }
  | { type: 'error'; id?: number; message: string; code?: string };

export type { AudioCodec, EncodedChunk };
