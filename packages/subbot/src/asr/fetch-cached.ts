/**
 * Fetch a large file through the Cache API with progress.
 *
 * Models are tens of megabytes and the same on every page that uses them, so the
 * second visit must not download them again. The Cache API is the store that is
 * keyed by URL, shared across the origin's pages and workers, and evicted by the
 * browser under pressure rather than by us. A browser without it (a private window
 * in some builds) just fetches.
 */
export type Progress = (loaded: number, total: number) => void;

/**
 * How often in a row a download that broke off is taken up again without a byte more, and
 * after how long, longer each time: twenty seconds in all, a phone changing networks.
 */
const RETRIES = 7;
const RETRY_MS = 700;

export interface Fetched {
  bytes: Uint8Array;
  /** Settles once the bytes are in the cache or never will be: whether the next run has them. */
  stored: Promise<boolean>;
}

/** `right` says whether the bytes are such a file at all: an error page sent as one is not kept. */
export async function fetchCached(
  url: string,
  cacheName: string,
  onProgress?: Progress,
  right: (bytes: Uint8Array) => boolean = () => true,
): Promise<Fetched> {
  let cache: Cache | null = null;
  try {
    cache = (await caches?.open(cacheName)) ?? null;
    const hit = cache && (await cache.match(url));
    if (hit) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      onProgress?.(bytes.length, bytes.length);
      return { bytes, stored: Promise.resolve(true) };
    }
  } catch {
    cache = null;
  }

  const { bytes, whole } = await download(url, onProgress);
  // Stored as its own response, so a redirect or an opaque filter on the original never
  // stops it being readable next time. Nobody waits for it: the bytes are in hand, and
  // writing tens of megabytes is time the first line would have to wait. A failure is a
  // full quota or a private window.
  const store = async (to: Cache): Promise<boolean> => {
    const type = { 'content-type': 'application/octet-stream' };
    await to.put(url, new Response(bytes, { headers: type }));
    return true;
  };
  const stored = cache && whole && right(bytes) ? store(cache) : Promise.resolve(false);
  return { bytes, stored: stored.catch(() => false) };
}

/**
 * All of `url`, and whether that is as much as was promised. A connection that drops on
 * the way goes on from where it was, for as long as each new one brings more.
 */
async function download(
  url: string,
  onProgress?: Progress,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; whole: boolean }> {
  let buffer = new Uint8Array(0);
  let loaded = 0;
  let total = 0;
  let ended = 0;
  let most = 0;
  let tries = 0;
  const all = () => ({ bytes: buffer.subarray(0, loaded), whole: loaded >= total });
  for (;;) {
    try {
      const res = await fetch(url, loaded ? { headers: { range: `bytes=${loaded}-` } } : undefined);
      // Nothing after what is here: a wrong length was told.
      if (loaded && res.status === 416) return all();
      if (!res.ok || !res.body) throw new Error(`${url} answered ${res.status}`);
      if (res.status !== 206) {
        loaded = 0;
        total = Number(res.headers.get('content-length') ?? 0);
        // One buffer of the size promised, not the pieces and then a copy of them.
        buffer = new Uint8Array(total || 1 << 20);
      }
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        // Short of its length it broke off, whatever the connection says. At the same byte
        // twice, the length was wrong.
        if (done && loaded < total && loaded !== ended) {
          ended = loaded;
          throw new Error(`${url} ended after ${loaded} of ${total} bytes`);
        }
        if (done) return all();
        if (loaded + value.length > buffer.length) {
          const more = new Uint8Array(Math.max(buffer.length * 2, loaded + value.length));
          more.set(buffer.subarray(0, loaded));
          buffer = more;
        }
        buffer.set(value, loaded);
        loaded += value.length;
        onProgress?.(loaded, total || loaded);
      }
    } catch (e) {
      if (total && loaded >= total) return all();
      if (loaded > most) {
        most = loaded;
        tries = 0;
      }
      if (!most || ++tries > RETRIES) throw e;
      await new Promise((r) => setTimeout(r, tries * RETRY_MS));
    }
  }
}

/** Whether `url` is already stored, without fetching. */
export async function isCached(url: string, cacheName: string): Promise<boolean> {
  try {
    const cache = await caches?.open(cacheName);
    return Boolean(cache && (await cache.match(url)));
  } catch {
    return false;
  }
}
