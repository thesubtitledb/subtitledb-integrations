/**
 * Where the bytes come from for a given element and player.
 *
 * Players that fetch segments themselves (hls.js, dash.js, Shaka) know the
 * manifest URL, and the manifest is the random-access index the backfill needs,
 * so it is read directly. A plain element is read from its source: a blob, or a URL
 * with Range support.
 *
 * A host may answer the player and not the worker: the page has the player send a header
 * or a cookie, or the host wants to see the page's address, which a request of a worker
 * does not carry. The page then makes the requests, through the player where it has a way.
 */
import type { Answer, SourceSpec } from './asr/protocol.js';
import { SubbotError } from './errors.js';
import { ASK_MS, type Ask, LOAD_MS } from './workers.js';

export interface Plan {
  spec: SourceSpec;
  /** The way to ask for it when the host does not answer the worker. */
  ask?: Ask;
}

type LoaderClass = new (
  config: unknown,
) => {
  load: (context: object, config: object, callbacks: object) => void;
  destroy?: () => void;
};

interface HlsLike {
  url?: string;
  on: (event: string, fn: (event: string, data: unknown) => void) => void;
  levels?: unknown[];
  config?: { loader?: LoaderClass; pLoader?: LoaderClass; fLoader?: LoaderClass };
}

interface DashRequest {
  url: string;
  headers?: Record<string, string>;
  credentials?: string | null;
}

interface DashLike {
  /** The URL, or the parsed manifest that a page may hand it instead. */
  getSource: () => string | { url?: string } | undefined;
  on: (event: string, fn: (e: unknown) => void) => void;
  getXHRWithCredentialsForType?: (type: string) => boolean;
  /** From dash.js 5 on. */
  addRequestInterceptor?: (fn: (r: DashRequest) => Promise<DashRequest>) => void;
}

interface ShakaRequest {
  headers: Record<string, string>;
}

interface ShakaResponse {
  uri?: string;
  data: ArrayBuffer | ArrayBufferView;
  headers?: Record<string, string>;
  status?: number;
}

interface ShakaLike {
  getAssetUri: () => string | null;
  /** 'HLS', 'DASH' or 'MSS'. Null when it plays a file. */
  getManifestType?: () => string | null;
  getNetworkingEngine: () => {
    request: (type: number, request: ShakaRequest) => { promise: Promise<ShakaResponse> };
  } | null;
}

function isHls(p: unknown): p is HlsLike {
  const o = p as Partial<HlsLike> | null;
  return Boolean(o && typeof o.on === 'function' && Array.isArray(o.levels) && 'url' in o);
}

function isDash(p: unknown): p is DashLike {
  const o = p as Partial<DashLike> | null;
  return Boolean(o && typeof o.getSource === 'function' && typeof o.on === 'function');
}

function isShaka(p: unknown): p is ShakaLike {
  const o = p as Partial<ShakaLike> | null;
  return Boolean(
    o && typeof o.getAssetUri === 'function' && typeof o.getNetworkingEngine === 'function',
  );
}

const rangeOf = ([from, to]: [number, number]) => `bytes=${from}-${to - 1}`;
/** The status of an answer that came as bytes alone. */
const fine = (range: [number, number] | null) => (range ? 206 : 200);
/** One that came without them. */
const no = (status: number): Answer => ({ status, body: '' });

/** A film that is sent whole is not collected in the page: the worker reads one as it comes in. */
const WHOLE = 1 << 26;

/** As the page itself asks, `like` it is told to: with its address, unless it hides that. */
async function pageAsk(
  url: string,
  range: [number, number] | null,
  like: RequestInit = {},
): Promise<Answer> {
  const headers = { ...(like.headers as object), ...(range && { range: rangeOf(range) }) };
  const stop = new AbortController();
  const within = (ms: number, what: string) =>
    setTimeout(() => stop.abort(new Error(`${url} ${what}`)), ms);
  let limit = within(ASK_MS, 'did not answer');
  try {
    const r = await fetch(url, { ...like, headers, signal: stop.signal });
    clearTimeout(limit);
    limit = within(LOAD_MS, 'did not come in time');
    const size = Number(r.headers.get('content-length') ?? Number.POSITIVE_INFINITY);
    if (range && r.status === 200 && size >= WHOLE) {
      await r.body?.cancel();
      throw new Error(`${url} answers no byte ranges`);
    }
    const body = await r.arrayBuffer();
    return { status: r.status, url: r.url, headers: Object.fromEntries(r.headers), body };
  } finally {
    clearTimeout(limit);
  }
}

/** With the loader hls.js uses, or the page gave it: what `xhrSetup` does to a request is done. */
const hlsAsk =
  (hls: HlsLike): Ask =>
  (url, range, what) =>
    new Promise((resolve, reject) => {
      const { config } = hls;
      const own = { list: config?.pLoader, key: undefined, media: config?.fLoader }[what];
      const Loader = (own ?? config?.loader) as LoaderClass;
      const loader = new Loader(config);
      const over = (what: string) => {
        loader.destroy?.();
        reject(new Error(`${url} ${what}`));
      };
      const done = (a: Answer) => {
        resolve(a);
        loader.destroy?.();
      };
      loader.load(
        {
          url,
          headers: {},
          responseType: what === 'list' ? 'text' : 'arraybuffer',
          // As it calls them itself: the page's hooks may ask.
          type: {
            list: url === hls.url ? 'manifest' : 'level',
            key: 'key',
            media: 'media-fragment',
          }[what],
          ...(range && { rangeStart: range[0], rangeEnd: range[1] }),
        },
        {
          loadPolicy: {
            maxTimeToFirstByteMs: ASK_MS,
            maxLoadTimeMs: LOAD_MS,
            timeoutRetry: null,
            errorRetry: null,
          },
          // As it was called before hls.js 1.4.
          timeout: LOAD_MS,
          maxRetry: 0,
          retryDelay: 0,
          maxRetryDelay: 0,
        },
        {
          onSuccess: (r: { url?: string; data: ArrayBuffer | string; code?: number }) =>
            done({ status: r.code || fine(range), url: r.url, body: r.data }),
          onError: (e: { code: number }) =>
            e.code >= 400 ? done(no(e.code)) : over('could not be reached'),
          onTimeout: () => over('did not answer'),
          onAbort: () => over('was given up'),
        },
      );
    });

/** Through Shaka's networking engine, and with that the page's filters. */
const shakaAsk =
  (player: ShakaLike): Ask =>
  async (url, range, what) => {
    const net = player.getNetworkingEngine();
    if (!net) throw new Error('the player is gone');
    const { makeRequest, defaultRetryParameters } = net.constructor as unknown as {
      makeRequest: (urls: string[], retry: unknown) => ShakaRequest;
      defaultRetryParameters: () => unknown;
    };
    const request = makeRequest([url], defaultRetryParameters());
    if (range) request.headers.Range = rangeOf(range);
    let r: ShakaResponse;
    try {
      // Its types of request, which the page's filters look at.
      r = await net.request({ list: 0, media: 1, key: 6 }[what], request).promise;
    } catch (e) {
      // Its errors: 1001 is what a host answers that is not the thing asked for.
      const { code, data } = e as { code?: number; data?: unknown[] };
      if (code === 1001) return no(Number(data?.[1]));
      throw e;
    }
    const { data } = r;
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    // A copy: what the player loaded may be kept by it.
    const { headers, uri: at } = r;
    return { status: r.status ?? fine(range), url: at, headers, body: bytes.slice().buffer };
  };

/** What each dash.js sent with its last request to each host, for the film it plays. */
const sent = new WeakMap<object, { film: string; by: Map<string, RequestInit> }>();
/** How long to wait for its next one. It asks for a segment every few seconds of playing. */
const HEAR_MS = 20_000;

function listen(player: DashLike, film: string): Map<string, RequestInit> {
  const known = sent.get(player);
  // The next film may take another key, and the player's reset() between them ends this.
  if (known?.film === film) return known.by;
  const by = new Map<string, RequestInit>();
  sent.set(player, { film, by });
  // After the page's own, so what those add is seen.
  player.addRequestInterceptor?.((r) => {
    const headers = Object.entries(r.headers ?? {}).filter(([k]) => !/^(range$|cmcd-)/i.test(k));
    by.set(new URL(r.url, location.href).origin, {
      headers: Object.fromEntries(headers),
      credentials: r.credentials === 'include' ? 'include' : 'same-origin',
    });
    return Promise.resolve(r);
  });
  return by;
}

/**
 * dash.js makes no requests for others. The page makes them, with the cookies the player is
 * set to send, and when that is not enough with what the player sends the same host next.
 */
const dashAsk =
  (player: DashLike, film: string): Ask =>
  async (url, range, what) => {
    const by = listen(player, film);
    const { origin } = new URL(url);
    const type = what === 'list' ? 'MPD' : 'MediaSegment';
    const cookies = player.getXHRWithCredentialsForType?.(type);
    const like = by.get(origin);
    const plain: RequestInit = { credentials: cookies ? 'include' : 'same-origin' };
    // A host that wants a header may not even let the page see that it said no.
    const first = await pageAsk(url, range, like ?? plain).catch((e: Error) => e);
    const refused = first instanceof Error || first.status >= 400;
    if (refused && !like && player.addRequestInterceptor) {
      for (let t = 0; t < HEAR_MS && !by.has(origin); t += 250)
        await new Promise((r) => setTimeout(r, 250));
      if (by.has(origin)) return pageAsk(url, range, by.get(origin));
    }
    if (first instanceof Error) throw first;
    return first;
  };

/** What a player plays, and how to ask for it as it does. Null for a player not known here. */
function streamOf(
  player: unknown,
): { url?: string | null; kind?: string | null; ask?: Ask } | null {
  if (isHls(player))
    return { url: player.url, kind: 'hls', ask: player.config?.loader && hlsAsk(player) };
  if (isDash(player)) {
    const source = player.getSource();
    const url = typeof source === 'string' ? source : source?.url;
    return { url, kind: 'dash', ask: dashAsk(player, url ?? '') };
  }
  if (isShaka(player))
    return {
      url: player.getAssetUri(),
      kind: player.getManifestType?.()?.toLowerCase(),
      ask: shakaAsk(player),
    };
  return null;
}

/** `base`: the address of the page. A worker has none that another could start from. */
function specOf(from: string, base: string, kind?: string | null): SourceSpec {
  const url = new URL(from, base).href;
  const path = url.split(/[?#]/)[0] ?? url;
  if (kind === 'dash' || /\.mpd$/i.test(path)) return { kind: 'dash', url };
  if (kind === 'hls' || /\.m3u8$/i.test(path)) return { kind: 'hls', url };
  return { kind: 'url', url };
}

/** What is playing, to tell a new film from the same one attached again. */
export function sourceOf(media: HTMLMediaElement, player: unknown): string {
  return streamOf(player)?.url || media.currentSrc || media.src;
}

/** Work out how to read the audio of `media` played by `player`. */
export function planFor(media: HTMLMediaElement, player: unknown, override?: string): Plan {
  const credentials = media.crossOrigin === 'use-credentials' ? 'include' : 'same-origin';
  const { baseURI } = media;
  const plain = (url: string): Plan => ({
    spec: specOf(url, baseURI),
    ask: (u, range) => pageAsk(u, range, { credentials }),
  });
  if (override) return plain(override);
  const stream = streamOf(player);
  if (stream?.url) return { spec: specOf(stream.url, baseURI, stream.kind), ask: stream.ask };
  const src = media.currentSrc || media.src;
  if (!src)
    throw new SubbotError('the media element has no source to read audio from', 'no_source');
  // A blob URL is either a File the page chose (readable) or a MediaSource (not).
  return src.startsWith('blob:') ? { spec: specOf(src, baseURI) } : plain(src);
}
