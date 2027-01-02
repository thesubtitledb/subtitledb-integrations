/** What counts as a film or an episode, rather than an ad, a trailer or a preview. */

import { isCamera, isLive } from './live.js';

/** Seconds. */
export const FILM = 120;
/** Pixels: the bar has its place in no less, and an ad has a frame of 300. */
const LEAST = 320;

/**
 * What may be a film, in the main place of its page. It need not play, nor tell how long it is:
 * many a player loads nothing before it is played, and a broadcast has no end. What is known to
 * be short is none, nor is a camera.
 */
export function isFilm(v: HTMLVideoElement): boolean {
  if (isCamera(v) || (v.duration < FILM && !isLive(v))) return false;
  // Not known yet: what plays by itself without a sound, over and over, is a decoration.
  if (!v.duration && v.muted && v.loop) return false;
  return v.getBoundingClientRect().width >= Math.max(LEAST, Math.min(400, innerWidth * 0.4));
}

/** The one of them that plays, or else the largest. */
export function mainFilm(videos: HTMLVideoElement[]): HTMLVideoElement | undefined {
  const films = videos.filter((v) => v.isConnected && isFilm(v));
  const size = (v: HTMLVideoElement) => v.clientWidth * v.clientHeight;
  return films.find((v) => !v.paused) ?? films.sort((x, y) => size(y) - size(x))[0];
}

/** A site puts this on a video, or on what is around it, to have no bar there. */
const BARLESS = '[data-tsdb-no-overlay]';

/** Whether the site wants no bar on it. A player's component may hold the video. */
export function barless(v: Element): boolean {
  if (v.closest(BARLESS)) return true;
  const { host } = v.getRootNode() as ShadowRoot;
  return Boolean(host) && barless(host);
}

/** What tap.ts sends from the host of a shadow root, as a video's own events end there. */
export const INSIDE = 'tsdb-video';

/** Every <video> in the document, including inside open shadow roots. */
export function findVideos(root: Document | ShadowRoot | Element): HTMLVideoElement[] {
  const out = Array.from(root.querySelectorAll('video'));
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const sr = (n as Element).shadowRoot;
    if (sr) out.push(...findVideos(sr));
  }
  return out;
}

/** The videos an event is about. */
export function videosOf(e: Event): HTMLVideoElement[] {
  const { target } = e;
  if (target instanceof HTMLVideoElement) return [target];
  const root = e.type === INSIDE && target instanceof Element && target.shadowRoot;
  return root ? findVideos(root) : [];
}
