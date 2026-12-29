/**
 * Where the sound of a video can be read without touching its player: in its file, in a playlist
 * the page has fetched, or in what the player has been given so far (tap.ts keeps that).
 */
import { AudioWorker, type Spawn } from '@subtitledb/subbot';
import type { SourceSpec } from '@subtitledb/subbot/listen';
import { hasFile } from './ai-check.js';
import type { Answer } from './tap.js';

/** A source for each time it is opened: a port can be handed over only once. */
export type Feed = () => Promise<SourceSpec>;
export interface From {
  /** Null: SubBot finds it, as the video has an address. */
  feed: Feed | null;
  /** Only what the player was given is there, and the rest comes as it plays. */
  asPlayed: boolean;
}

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

/** `spawn` is to try a playlist with. What it throws has a message of its own for the viewer. */
export async function sourceOf(
  video: HTMLVideoElement,
  spawn: Spawn,
  signal: AbortSignal,
): Promise<From> {
  if (hasFile(video)) return { feed: null, asPlayed: false };
  const until = performance.now() + STREAMS_MS;
  for (const url of globalThis.__tsdb?.streams() ?? []) {
    const left = until - performance.now();
    if (left <= 0) break;
    const kind = /\.mpd(\?|$)/i.test(url) ? 'dash' : 'hls';
    const w = new AudioWorker(spawn, () => {});
    const late = new Promise<null>((ok) => setTimeout(ok, left, null));
    const got = await Promise.race([w.open({ kind, url }), late]).catch((err) => {
      console.info('SubtitleDB: not its playlist', err);
      return null;
    });
    w.terminate();
    signal.throwIfAborted();
    if (got && Math.abs(got.duration - video.duration) <= 2)
      return { feed: async () => ({ kind, url }), asPlayed: false };
  }
  const src = video.currentSrc || video.src;
  const got = await ask(src);
  signal.throwIfAborted();
  // The page was open before the extension was there.
  if (!got) throw new Error('no tap');
  const { answer, port } = got;
  port.close();
  if (answer.is === 'none') throw new Error('no sound');
  if (answer.is === 'file') {
    const { file: blob } = answer;
    return { feed: async () => ({ kind: 'blob', blob }), asPlayed: false };
  }
  return {
    asPlayed: true,
    async feed() {
      const again = await ask(src);
      if (again?.answer.is !== 'fed') throw new Error('no sound');
      return { kind: 'fed', port: again.port };
    },
  };
}
