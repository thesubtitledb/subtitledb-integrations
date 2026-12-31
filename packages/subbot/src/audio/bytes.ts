/**
 * Random access to the bytes of a media file, from a URL, a Blob or memory.
 *
 * Every demuxer reads through this and never the whole file: a feature film is
 * gigabytes, and what a transcription needs at any moment is one header and a few
 * seconds of audio frames. `read(start, end)` is end-exclusive.
 */
import type { Wanted } from '../asr/protocol.js';
import { SubbotError } from '../errors.js';

export interface ByteSource {
  /** Total length, or null when the server would not say. */
  size: number | null;
  /**
   * The bytes of `[start, end)`, or as far as the source goes. One that is still coming in
   * answers once it has `least`: what is past that is asked for to save a request.
   */
  read(start: number, end: number, least?: number): Promise<Uint8Array>;
  /** A body that broke off ends here: what is past it will not come from this one. */
  broken?: number;
}

export function fromBytes(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.length,
    async read(start, end) {
      return bytes.subarray(start, Math.min(end, bytes.length));
    },
  };
}

export function fromBlob(blob: Blob): ByteSource {
  return {
    size: blob.size,
    async read(start, end) {
      return new Uint8Array(await blob.slice(start, Math.min(end, blob.size)).arrayBuffer());
    },
  };
}

export const RETRIES = 2;
export const RETRY_MS = 300;
/** Requests in flight at once for one window. */
export const READS = 6;

/**
 * `read` for each of `items`, `READS` at a time, the answers in order. A window of audio
 * in a high-bitrate MP4 is dozens of ranges (the audio sits between ~100 KB runs of
 * video), one in a stream a few segments, and one after another each is a full round
 * trip to the host.
 */
export async function readAll<A, B>(
  items: readonly A[],
  read: (item: A) => Promise<B>,
  signal?: AbortSignal,
): Promise<B[]> {
  const out: B[] = new Array(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      signal?.throwIfAborted();
      const i = next++;
      out[i] = await read(items[i] as A);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS, items.length) }, lane));
  return out;
}

/**
 * A body read while it arrives. A read waits for its own bytes and no more: the head of
 * a soundtrack is enough to start on, and its end may be seconds away.
 */
export function fromBody(res: Response): ByteSource {
  // Of an encoded body the header gives the size on the wire, not of what is read here.
  const told = res.headers.get('content-encoding') ? 0 : Number(res.headers.get('content-length'));
  let bytes = new Uint8Array(told || 1 << 20);
  let have = 0;
  let over = false;
  let failed: unknown;
  let waiting: Array<() => void> = [];
  const src: ByteSource = {
    size: told || null,
    async read(start, end, least = end) {
      while (have < least && !over) await new Promise<void>((r) => waiting.push(r));
      if (have < least && failed) throw failed;
      return bytes.subarray(start, Math.min(end, have));
    },
  };
  const pull = async (): Promise<void> => {
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (have + value.length > bytes.length) {
        const more = new Uint8Array(Math.max(bytes.length * 2, have + value.length));
        more.set(bytes.subarray(0, have));
        bytes = more;
      }
      bytes.set(value, have);
      have += value.length;
      wake();
    }
    src.size = have;
  };
  const wake = () => {
    const all = waiting;
    waiting = [];
    for (const go of all) go();
  };
  pull()
    .catch((e) => {
      failed = e;
      src.broken = have;
    })
    .finally(() => {
      over = true;
      wake();
    });
  return src;
}

/** What a host sends whole for a part of it may be this large. */
const WHOLE = 1 << 26;

/** An error when a host was asked for a part of a film and sends all of it. */
export async function partOnly(res: Response): Promise<void> {
  const size = Number(res.headers.get('content-length') ?? Number.POSITIVE_INFINITY);
  if (res.status !== 200 || size < WHOLE) return;
  await res.body?.cancel();
  throw new SubbotError(`${res.url} answers no byte ranges`, 'audio_unreadable');
}

/** `fetch`, told what the request is for as well. */
export type Fetch = (url: string, init?: RequestInit, what?: Wanted) => Promise<Response>;

/**
 * `fetch` for a part of a film, asked for again where that helps. Chrome refuses a part of a
 * file while it writes another one of it into its cache (ERR_CACHE_OPERATION_NOT_SUPPORTED),
 * as when several are asked for at once, and a host may break off: then once more, past the cache.
 */
export async function fetchPart(
  fetchFn: Fetch,
  url: string,
  init: RequestInit,
  what?: Wanted,
): Promise<Response> {
  const ask = async (more?: RequestInit) => {
    const res = await fetchFn(url, { ...init, ...more }, what);
    if (res.status !== 206) return res;
    return new Response(await res.arrayBuffer(), { status: 206, headers: res.headers });
  };
  let res = await ask().catch(() => ask({ cache: 'no-store' }));
  // A 5xx is often one bad node behind a balancer (archive.org has them): ask again.
  for (let i = 1; i <= RETRIES && res.status >= 500; i++) {
    await new Promise((r) => setTimeout(r, RETRY_MS * i));
    res = await ask();
  }
  return res;
}

/**
 * A URL read with Range requests. The first read learns the size from Content-Range.
 * The browser's cache may answer a part with all of a large file, which the server would not:
 * then it is asked past the cache. A server that answers 200 itself has no range support; the whole body
 * is then kept and every later read is served from it, which is right for a small
 * file and the only option for a large one.
 */
export function fromUrl(url: string, fetchFn: Fetch = fetch): ByteSource {
  let size: number | null = null;
  let whole: ByteSource | null = null;
  let again: Promise<Uint8Array> | null = null;
  let past = false;

  const get = async (start: number, end: number, least?: number): Promise<Uint8Array> => {
    const ask = () =>
      fetchPart(fetchFn, url, {
        headers: { range: `bytes=${start}-${end - 1}` },
        ...(past ? { cache: 'no-store' as const } : {}),
      });
    let res = await ask();
    if (!past && res.status === 200 && Number(res.headers.get('content-length')) >= WHOLE) {
      past = true;
      await res.body?.cancel();
      res = await ask();
    }
    const told = /\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '');
    if (told) size = Number(told[1]);
    // Past the end of a file that did not say where that is.
    if (res.status === 416) return new Uint8Array(0);
    if (res.status === 206) {
      const got = new Uint8Array(await res.arrayBuffer());
      // A server may answer with less than it was asked for.
      const rest = start + got.length;
      if (!got.length || size === null || rest >= Math.min(end, size)) return got;
      return concat([got, await get(rest, end)]);
    }
    if (res.status === 200) {
      whole = fromBody(res);
      return whole.read(start, end, least);
    }
    throw new SubbotError(`reading ${url} answered ${res.status}`, 'audio_unreadable');
  };

  const src: ByteSource = {
    get size() {
      return whole ? whole.size : size;
    },
    async read(start, end, least) {
      if (again) {
        await again;
        return src.read(start, end, least);
      }
      const need = Math.min(least ?? end, whole?.size ?? end);
      if (whole?.broken !== undefined && whole.broken < need) {
        // What is past the break is asked for again, once for all who wait for it: the
        // answer is the whole file again.
        size = whole.size;
        whole = null;
        again = get(start, end, least);
        try {
          return await again;
        } finally {
          again = null;
        }
      }
      return whole ? whole.read(start, end, least) : get(start, end, least);
    },
  };
  return src;
}

/**
 * Read-ahead over a source. A demuxer walks headers a few bytes at a time, and a
 * Range request per box would be thousands of round trips; this turns them into one
 * per `chunk` bytes.
 */
export class Reader {
  private cache: { start: number; data: Uint8Array } | null = null;

  constructor(
    readonly src: ByteSource,
    public chunk = 256 * 1024,
  ) {}

  get size(): number | null {
    return this.src.size;
  }

  /** A reader of its own that has just this much, from one request. */
  async part(start: number, end: number): Promise<Reader> {
    const r = new Reader(this.src, this.chunk);
    r.cache = { start, data: await this.src.read(start, end) };
    return r;
  }

  async read(start: number, end: number): Promise<Uint8Array> {
    if (end <= start) return new Uint8Array(0);
    const c = this.cache;
    const have = c && start >= c.start ? c.data.subarray(start - c.start) : new Uint8Array(0);
    if (have.length >= end - start) return have.subarray(0, end - start);
    // Only what is not here yet: the index of an MP4 is often larger than one chunk.
    const from = start + have.length;
    const more = await this.src.read(from, Math.max(end, from + this.chunk), end);
    const data = have.length ? concat([have, more]) : more;
    this.cache = { start, data };
    return data.subarray(0, end - start);
  }
}

/** Big-endian field reads, the byte order of every container this handles but EBML's vints. */
export const be = {
  u16: (b: Uint8Array, p: number): number => ((b[p] ?? 0) << 8) | (b[p + 1] ?? 0),
  u24: (b: Uint8Array, p: number): number =>
    ((b[p] ?? 0) << 16) | ((b[p + 1] ?? 0) << 8) | (b[p + 2] ?? 0),
  u32: (b: Uint8Array, p: number): number =>
    ((b[p] ?? 0) * 0x1000000 +
      (((b[p + 1] ?? 0) << 16) | ((b[p + 2] ?? 0) << 8) | (b[p + 3] ?? 0))) >>>
    0,
  u64: (b: Uint8Array, p: number): number => be.u32(b, p) * 0x100000000 + be.u32(b, p + 4),
  i32: (b: Uint8Array, p: number): number => be.u32(b, p) | 0,
  fourcc: (b: Uint8Array, p: number): string =>
    String.fromCharCode(b[p] ?? 0, b[p + 1] ?? 0, b[p + 2] ?? 0, b[p + 3] ?? 0),
};

export function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
