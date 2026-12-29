/**
 * The playlists (HLS, DASH) a page has fetched. A player that feeds the video itself mostly
 * reads one, and the sound can then be read from there, without touching the player.
 */
declare global {
  /** Kept by spot.ts, which is there before the page: what comes later is told of 250 files only. */
  var __tsdbStreams: { url: string; at: number }[] | undefined;
  /** When a video was last given something else to play. */
  var __tsdbTurned: number | undefined;
}

export function watchStreams(): void {
  if (globalThis.__tsdbStreams) return;
  const seen: { url: string; at: number }[] = [];
  globalThis.__tsdbStreams = seen;
  document.addEventListener(
    'loadstart',
    () => {
      globalThis.__tsdbTurned = performance.now();
    },
    true,
  );
  try {
    new PerformanceObserver((list) => {
      for (const { name: url, startTime: at } of list.getEntries()) {
        if (!/^https?:.*\.(m3u8|mpd)(\?|$)/i.test(url)) continue;
        const old = seen.find((x) => x.url === url);
        if (old) old.at = at;
        else seen.push({ url, at });
      }
    }).observe({ type: 'resource', buffered: true });
  } catch {
    // A browser that does not tell.
  }
}

/** A player may read a playlist this long before the video is given anything, in ms. */
const BEFORE = 10_000;

/**
 * The last few, the oldest first: a film's main playlist comes before those it names. Those of
 * the film before this one come last, as an episode may be as long as the next.
 */
export const streams = (): string[] => {
  const since = (globalThis.__tsdbTurned ?? 0) - BEFORE;
  const all = globalThis.__tsdbStreams ?? [];
  const now = all.filter((x) => x.at >= since).slice(-8);
  const old = all.filter((x) => x.at < since).slice(-8);
  return [...now, ...old].slice(0, 8).map((x) => x.url);
};
