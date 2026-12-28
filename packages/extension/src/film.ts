/** What counts as a film or an episode, rather than an ad, a trailer or a preview. */

/** Seconds. */
export const FILM = 120;

/** A film is here, in the main place of its page. It need not play: a browser may not let it. */
export function isFilm(v: HTMLVideoElement): boolean {
  return (
    v.duration >= FILM &&
    Number.isFinite(v.duration) &&
    v.getBoundingClientRect().width >= Math.min(400, innerWidth * 0.4)
  );
}
