/** What counts as a film or an episode, rather than an ad, a trailer or a preview. */

/** Seconds. */
export const FILM = 300;

/** A film is playing here, in the main place of its page. */
export function isFilm(v: HTMLVideoElement): boolean {
  return (
    !v.paused &&
    v.duration >= FILM &&
    Number.isFinite(v.duration) &&
    v.getBoundingClientRect().width >= innerWidth * 0.4
  );
}
