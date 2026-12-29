/**
 * The playlists (HLS, DASH) a page has fetched. A player that feeds the video itself mostly
 * reads one, and the sound can then be read from there, without touching the player.
 */
declare global {
  /** Kept by spot.ts, which is there before the page: what comes later is told of 250 files only. */
  var __tsdbStreams: string[] | undefined;
}

export function watchStreams(): void {
  if (globalThis.__tsdbStreams) return;
  const seen: string[] = [];
  globalThis.__tsdbStreams = seen;
  try {
    new PerformanceObserver((list) => {
      for (const { name } of list.getEntries())
        if (/^https?:.*\.(m3u8|mpd)(\?|$)/i.test(name) && !seen.includes(name)) seen.push(name);
    }).observe({ type: 'resource', buffered: true });
  } catch {
    // A browser that does not tell.
  }
}

/** The last few, the oldest first: a film's main playlist comes before those it names. */
export const streams = (): string[] => (globalThis.__tsdbStreams ?? []).slice(-8);
