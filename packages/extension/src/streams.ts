/**
 * The playlists (HLS, DASH) a page has fetched. A player that feeds the video itself mostly
 * reads one, and the sound can then be read from there, without touching the player.
 */
declare global {
  /** Kept by spot.ts, which is there before the page: what comes later is told of 250 files only. */
  var __tsdbStreams: { url: string; at: number; read?: boolean }[] | undefined;
  /** When the videos of the page were given something else to play. */
  var __tsdbTurned: number[] | undefined;
}

export function watchStreams(): void {
  if (globalThis.__tsdbStreams) return;
  const seen: { url: string; at: number; read?: boolean }[] = [];
  const turned: number[] = [];
  globalThis.__tsdbStreams = seen;
  globalThis.__tsdbTurned = turned;
  document.addEventListener(
    'loadstart',
    () => {
      turned.push(performance.now());
      if (turned.length > 1000) turned.shift();
    },
    true,
  );
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
        const { name: url, startTime: at } = entry;
        if (!/^https?:.*\.(m3u8|mpd)(\?|$)/i.test(url)) continue;
        // It is 0 where the server did not let the page read the answer.
        const read = entry.responseStatus === 200;
        const old = seen.find((x) => x.url === url);
        if (old) Object.assign(old, { at, read });
        else seen.push({ url, at, read });
      }
    }).observe({ type: 'resource', buffered: true });
  } catch {
    // A browser that does not tell.
  }
}

/** Those whose answer the page got to see. */
export const readPlaylists = (): string[] =>
  (globalThis.__tsdbStreams ?? []).filter((x) => x.read).map((x) => x.url);

/** A player may read a playlist this long before the video is given anything, in ms. */
const BEFORE = 10_000;

/**
 * The last few, with what was read for the video that is on first: an episode may be as long as
 * the one before it. Of one video the oldest comes first, as its main playlist does before those
 * that names. An ad has a turn too, and mostly no playlist.
 */
export const streams = (): string[] => {
  const turns = globalThis.__tsdbTurned ?? [];
  const turn = (at: number) => {
    const n = turns.filter((t) => t <= at).length;
    // The last one before it, or the next one if that is nearer.
    const next = (turns[n] ?? Infinity) - at;
    return next < BEFORE && next < at - (turns[n - 1] ?? -Infinity) ? n + 1 : n;
  };
  return (globalThis.__tsdbStreams ?? [])
    .map(({ url, at }) => ({ url, at, turn: turn(at) }))
    .sort((a, b) => b.turn - a.turn || a.at - b.at)
    .slice(0, 8)
    .map((x) => x.url);
};
