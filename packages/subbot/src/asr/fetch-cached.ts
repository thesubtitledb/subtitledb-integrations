/**
 * Fetch a large file through the Cache API with progress.
 *
 * Models are tens of megabytes and the same on every page that uses them, so the
 * second visit must not download them again. The Cache API is the store that is
 * keyed by URL, shared across the origin's pages and workers, and evicted by the
 * browser under pressure rather than by us. A browser without it (a private window
 * in some builds) just fetches.
 */
import { SubbotError } from '../errors.js';
import { limitedFetch } from '../silence.js';

export type Progress = (loaded: number, total: number) => void;

/**
 * How often in a row a download that broke off is taken up again without a byte more, and
 * after how long, longer each time: twenty seconds in all, a phone changing networks.
 */
const RETRIES = 7;
const RETRY_MS = 700;

export interface Fetched {
  bytes: Uint8Array;
  /** Puts the bytes in the cache, if they are not there: whether the next run has them. */
  store: () => Promise<boolean>;
  /** With an order asked for, and the file not on this device: each part of it, once it is in. */
  parts?: Array<Promise<Uint8Array>>;
}

/**
 * The parts of a file, `[start, end)` each and all of it together, in the order they are
 * wanted, and how much of one to ask for at a time. The `first` ones have the line to
 * themselves: the others are asked for once those are in.
 */
export interface Order {
  size: number;
  parts: Array<[number, number]>;
  first: number;
  piece: number;
}

/** Requests side by side: one alone does not fill a fast line. */
const LANES = 4;

/** `right` says whether the bytes are such a file at all: an error page sent as one is not kept. */
export async function fetchCached(
  url: string,
  cacheName: string,
  onProgress?: Progress,
  right: (bytes: Uint8Array) => boolean = () => true,
  order?: Order,
): Promise<Fetched> {
  let cache: Cache | null = null;
  try {
    cache = (await caches?.open(cacheName)) ?? null;
    const hit = cache && (await cache.match(url));
    if (hit) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      onProgress?.(bytes.length, bytes.length);
      return { bytes, store: async () => true };
    }
  } catch {
    cache = null;
  }

  // Stored as its own response, so a redirect or an opaque filter on the original never
  // stops it being readable next time. When that is, is for the caller to say: it holds a
  // worker up for some 60 ms. A failure is a full quota or a private window.
  const store = async (bytes: Uint8Array<ArrayBuffer>): Promise<boolean> => {
    if (!cache || !right(bytes)) return false;
    const type = { 'content-type': 'application/octet-stream' };
    await cache.put(url, new Response(bytes, { headers: type }));
    return true;
  };
  const no = () => false;
  const bytes = new Uint8Array(order?.size ?? 0);
  const file: File = { url };
  const parts = order && inOrder(file, order, bytes, onProgress);
  // A host that gives whole files only says so to the first request, and is asked for that.
  if (parts && ((await parts[0]?.then(() => true, no)) || file.there)) {
    const all = Promise.all(parts).then(() => true, no);
    return { bytes, parts, store: async () => (await all) && store(bytes).catch(no) };
  }
  const got = await download({ url }, onProgress);
  return {
    bytes: got.bytes,
    store: async () => got.whole && store(got.bytes).catch(no),
  };
}

/** Each part of `file` into its place in `into`, a piece at a time. */
function inOrder(
  file: File,
  { size, parts, first, piece }: Order,
  into: Uint8Array<ArrayBuffer>,
  onProgress?: Progress,
): Array<Promise<Uint8Array>> {
  const queue: Array<() => void> = [];
  let free = LANES;
  let sum = 0;
  const get = async (from: number, to: number): Promise<void> => {
    if (free) free--;
    else await new Promise<void>((resolve) => queue.push(resolve));
    let here = 0;
    try {
      const { whole } = await download(
        file,
        (loaded) => {
          sum += loaded - here;
          here = loaded;
          onProgress?.(sum, size);
        },
        { into: into.subarray(from, to), from, size },
      );
      if (!whole) throw new SubbotError(`${file.url} ends before its time`, 'model_download');
    } catch (e) {
      file.failed ??= e;
      throw e;
    } finally {
      const next = queue.shift();
      if (next) next();
      else free++;
    }
  };
  const bring = async ([from, to]: [number, number]): Promise<Uint8Array> => {
    const pieces: Array<Promise<void>> = [];
    for (let at = from; at < to; at += piece) pieces.push(get(at, Math.min(at + piece, to)));
    await Promise.all(pieces);
    return into.subarray(from, to);
  };
  const soon = parts.slice(0, first).map(bring);
  const all = Promise.all(soon);
  const got = [...soon, ...parts.slice(first).map((part) => all.then(() => bring(part)))];
  // Whoever waits for one hears of its failure.
  for (const part of got) part.catch(() => {});
  return got;
}

/**
 * A file, and where a host that sends every request on to another had it: asking there takes
 * a tenth of the time.
 */
interface File {
  url: string;
  at?: string | undefined;
  /** Some of it came, so what goes wrong is the connection. False where it has no parts. */
  there?: boolean;
  /** Why a piece of it is not to be had: the others are of no use then. */
  failed?: unknown;
}

/**
 * All of `file`, or `part` of it, and whether that is as much as was promised. A connection
 * that drops on the way, or goes silent, goes on from where it was, for as long as each new
 * one brings more.
 */
export async function download(
  file: File,
  onProgress?: Progress,
  part?: { into: Uint8Array<ArrayBuffer>; from: number; size: number },
): Promise<{ bytes: Uint8Array<ArrayBuffer>; whole: boolean }> {
  const { url } = file;
  let buffer = part?.into ?? new Uint8Array(0);
  let loaded = 0;
  let total = buffer.length;
  let ended = 0;
  let most = 0;
  let tries = 0;
  let refused = false;
  const there = () => file.there || Boolean(part?.from);
  const all = () => ({ bytes: buffer.subarray(0, loaded), whole: loaded >= total });
  for (;;) {
    if (file.failed) throw file.failed;
    try {
      const range = part
        ? `bytes=${part.from + loaded}-${part.from + total - 1}`
        : `bytes=${loaded}-`;
      const init: RequestInit = {
        // The browser's own cache makes requests for one address wait for each other.
        ...(part ? { cache: 'no-store' } : {}),
        ...(part || loaded ? { headers: { range } } : {}),
      };
      const res = await limitedFetch(file.at ?? url, init, tries > 0);
      // Nothing after what is here: a wrong length was told.
      if (loaded && res.status === 416) return all();
      if (!res.ok || !res.body) {
        refused = !there();
        throw new Error(`${url} answered ${res.status}`);
      }
      if (part) {
        const of = res.headers.get('content-range')?.split('/')[1];
        if (res.status !== 206 || (of && Number(of) !== part.size)) {
          refused = true;
          file.there = false;
          res.body.cancel().catch(() => {});
          throw new Error(`${url} is not to be had in these parts`);
        }
      } else if (res.status !== 206) {
        loaded = 0;
        // Of an encoded body that is the size on the wire, not of what is read here.
        const packed = res.headers.has('content-encoding');
        total = packed ? 0 : Number(res.headers.get('content-length'));
        // One buffer of the size promised, not the pieces and then a copy of them.
        buffer = new Uint8Array(total || 1 << 20);
      }
      if (res.redirected) file.at = res.url;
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
        file.there ??= true;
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
      file.at = undefined;
      if (loaded > most) {
        most = loaded;
        tries = 0;
      }
      // A host that was never heard of may not be there at all.
      if (refused || ++tries > (there() ? RETRIES : 1))
        throw new SubbotError((e as Error).message, 'model_download', { cause: e });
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
