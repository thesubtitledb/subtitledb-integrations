/**
 * Where the sound of a video can be read without touching its player: in its file, in a playlist
 * the page has fetched, or in what the player has been given so far (tap.ts keeps that).
 */

import type { FromAudio, SourceSpec, ToAudio, WorkerLike } from '@subtitledb/subbot';
import { AudioWorker, type Spawn } from '@subtitledb/subbot';
import { hasFile } from './ai-check.js';
import { isLive } from './live.js';
import { near } from './near.js';
import type { Answer } from './tap.js';

/** A source for each time it is opened: a port can be handed over only once. */
export type Feed = () => Promise<SourceSpec>;
export interface From {
  /** Null: SubBot finds it, as the video has an address. */
  feed: Feed | null;
  /** A worker that has that open already, for the first that wants one. */
  open?: () => WorkerLike | null;
  /** Only what the player was given is there, and the rest comes as it plays. */
  asPlayed: boolean;
  /** That, and it is a broadcast. */
  live?: boolean;
}

/** So long a player may have nothing before it counts as one that cannot be heard, in ms. */
const NONE_MS = 8000;
/** How long the playlists a page has fetched are tried for. */
const STREAMS_MS = 15_000;
const ANSWER_MS = 2000;

/** Asks tap.ts for what is behind an address. Null when it is not on the page. */
function ask(src: string): Promise<{ answer: Answer; port: MessagePort } | null> {
  return new Promise((ok) => {
    const { port1: port, port2 } = new MessageChannel();
    const timer = setTimeout(ok, ANSWER_MS, null);
    port.onmessage = ({ data }: MessageEvent<Answer>) => {
      clearTimeout(timer);
      port.onmessage = null;
      ok({ answer: data, port });
    };
    window.postMessage({ tsdb: 'sound', src }, '*', [port2]);
  });
}

/**
 * What the player has of the film. Between an ad and that, or as it starts, there is nothing for
 * a moment.
 */
async function given(video: HTMLVideoElement, signal: AbortSignal) {
  const until = performance.now() + NONE_MS;
  for (;;) {
    const src = video.currentSrc || video.src;
    const got = await ask(src);
    signal.throwIfAborted();
    // The page was open before the extension was there.
    if (!got) throw new Error('no tap');
    got.port.close();
    if (got.answer.is !== 'none') return { src, answer: got.answer };
    if (performance.now() > until) throw new Error('no sound');
    await new Promise((ok) => setTimeout(ok, 300));
    signal.throwIfAborted();
  }
}

/** `spawn` is to try a playlist with. What it throws has a message of its own for the viewer. */
export async function sourceOf(
  video: HTMLVideoElement,
  spawn: Spawn,
  signal: AbortSignal,
): Promise<From> {
  if (hasFile(video)) return { feed: null, asPlayed: false };
  const until = performance.now() + STREAMS_MS;
  // The playlist of a broadcast has no more in it than its player loads.
  let live = isLive(video);
  for (const url of live ? [] : (globalThis.__tsdb?.streams() ?? [])) {
    const left = until - performance.now();
    if (left <= 0) break;
    const kind = /\.mpd(\?|$)/i.test(url) ? 'dash' : 'hls';
    const raw = byPage(spawn());
    const w = new AudioWorker(
      () => raw,
      () => {},
    );
    const late = new Promise<null>((ok) => setTimeout(ok, left, null));
    const got = await Promise.race([w.open({ kind, url }), late]).catch((err) => {
      console.info('SubtitleDB: not its playlist', err);
      // Its player may not have shown yet that it grows.
      live ||= /^live /.test(err?.message);
      return null;
    });
    if (signal.aborted || !got || !(Math.abs(got.duration - video.duration) <= 2)) {
      w.terminate();
      signal.throwIfAborted();
      continue;
    }
    let idle: WorkerLike | null = again(raw, got as FromAudio);
    signal.addEventListener('abort', () => idle?.terminate());
    const open = () => {
      const is = idle;
      idle = null;
      return is;
    };
    return { feed: async () => ({ kind, url }), open, asPlayed: false };
  }
  const { src, answer } = await given(video, signal);
  if (answer.is === 'file') {
    const { file: blob } = answer;
    return { feed: async () => ({ kind: 'blob', blob }), asPlayed: false };
  }
  return {
    asPlayed: true,
    live,
    async feed() {
      const again = await ask(src);
      if (again?.answer.is !== 'fed') throw new Error('no sound');
      return { kind: 'fed', port: again.port, live };
    },
  };
}

/** Whether the page is to ask for it: only what comes in pieces is the same for both. */
export const byList = ({ kind }: SourceSpec) => (/^(hls|dash)$/.test(kind) ? 'first' : false);

/** Longest for a request of the page, in ms: after that the worker makes it itself. */
const PAGE_MS = 20_000;
/** What a host sends whole for a part of it may be this large. */
const WHOLE = 1 << 26;

/**
 * The page makes the requests for what its player plays: the browser keeps what one of them has
 * loaded for the other, where a frame of ours has a cache of its own and all came twice. What the
 * page may not have the worker loads itself.
 */
export function byPage(w: WorkerLike): WorkerLike {
  const on: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(m, transfer) {
      const init = m as ToAudio;
      w.postMessage(init.type === 'init' ? { ...init, ask: byList(init.source) } : m, transfer);
    },
    terminate: () => w.terminate(),
  };
  w.onerror = (e) => on.onerror?.(e);
  w.onmessage = (e) => {
    const m = e.data as FromAudio;
    if (m.type !== 'fetch') return on.onmessage?.(e);
    void load(m.url, m.range).then(
      (answer) => w.postMessage({ type: 'fetched', n: m.n, answer }, [answer.body]),
      (err) => w.postMessage({ type: 'fetched', n: m.n, answer: null, message: String(err) }),
    );
  };
  return on;
}

export async function load(url: string, range: [number, number] | null) {
  // In Firefox a content script may read more than its page. The worker knows what is allowed.
  const its = (at: string) => {
    if (near(at) && !near(self.origin)) throw new Error(`${at} is for the worker to read`);
  };
  its(url);
  const headers: Record<string, string> = range
    ? { range: `bytes=${range[0]}-${range[1] - 1}` }
    : {};
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(PAGE_MS) });
  its(r.url);
  if (range && r.status === 200 && !(Number(r.headers.get('content-length') ?? WHOLE) < WHOLE)) {
    await r.body?.cancel();
    throw new Error(`${url} answers no byte ranges`);
  }
  const body = await r.arrayBuffer();
  return { status: r.status, url: r.url, headers: Object.fromEntries(r.headers), body };
}

/** A worker that was opened by somebody else: to the next one it opens at once. */
function again(w: WorkerLike, opened: FromAudio): WorkerLike {
  const on: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(m, transfer) {
      if ((m as ToAudio).type !== 'init') w.postMessage(m, transfer);
      else queueMicrotask(() => on.onmessage?.({ data: opened }));
    },
    terminate: () => w.terminate(),
  };
  w.onerror = (e) => on.onerror?.(e);
  w.onmessage = (e) => on.onmessage?.(e);
  return on;
}
