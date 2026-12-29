/** What counts as a film or an episode, rather than an ad, a trailer or a preview. */

/** Seconds. */
export const FILM = 120;
/** Pixels: the bar has its place in no less, and an ad has a frame of 300. */
const LEAST = 320;

/** A film is here, in the main place of its page. It need not play: a browser may not let it. */
export function isFilm(v: HTMLVideoElement): boolean {
  return (
    v.duration >= FILM &&
    Number.isFinite(v.duration) &&
    v.getBoundingClientRect().width >= Math.max(LEAST, Math.min(400, innerWidth * 0.4))
  );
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
