/**
 * Where the bytes come from for a given element and player.
 *
 * Libraries that fetch segments themselves (hls.js, dash.js, Shaka) know the
 * manifest URL, and the manifest is the random-access index the backfill needs,
 * so it is read directly. Most players have one of them inside, or tell the address
 * they were given. A plain element is read from its source: a blob, or a URL with Range
 * support.
 *
 * Of several soundtracks it is the one the viewer listens to, as far as the player tells.
 *
 * A host may answer the player and not the worker: the page has the player send a header
 * or a cookie, or the host wants to see the page's address, which a request of a worker
 * does not carry. The page then makes the requests, through the player where it has a way.
 */
import type { Answer, Sound, SourceSpec } from './asr/protocol.js';
import { partOnly } from './audio/bytes.js';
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

/** A soundtrack in any of the ways the libraries and the players describe one. */
interface TrackLike {
  name?: string;
  label?: string | null;
  labels?: Array<{ text?: string }>;
  lang?: string | null;
  language?: string;
  roles?: Array<string | { value?: string }>;
  audioRoles?: string[] | null;
  /** That it is on. */
  enabled?: boolean;
  selected?: boolean;
  active?: boolean;
}

interface HlsLike {
  media?: HTMLMediaElement | null;
  audioTracks?: TrackLike[];
  audioTrack?: number;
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
  attachSource: (source: string) => void;
  on: (event: string, fn: (e: unknown) => void) => void;
  getVideoElement?: () => HTMLMediaElement;
  getCurrentTrackFor?: (type: string) => TrackLike | null;
  getXHRWithCredentialsForType?: (type: string) => boolean;
  /** From dash.js 5 on. */
  addRequestInterceptor?: (fn: Hear) => void;
  removeRequestInterceptor?: (fn: Hear) => void;
}

type Hear = (r: DashRequest) => Promise<DashRequest>;

interface ShakaRequest {
  uris: string[];
  headers: Record<string, string>;
  method?: string;
  body?: BodyInit | null;
  allowCrossSiteCredentials?: boolean;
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
  getMediaElement?: () => HTMLMediaElement | null;
  getVariantTracks?: () => TrackLike[];
  getNetworkingEngine: () => {
    request: (type: number, request: ShakaRequest) => { promise: Promise<ShakaResponse> };
    registerRequestFilter: (fn: typeof handOver) => void;
    unregisterRequestFilter: (fn: typeof handOver) => void;
  } | null;
}

function isHls(p: unknown): p is HlsLike {
  const o = p as Partial<HlsLike> | null;
  return Boolean(o && typeof o.on === 'function' && Array.isArray(o.levels) && 'url' in o);
}

/** Bitmovin has a `getSource` too. */
function isDash(p: unknown): p is DashLike {
  const o = p as Partial<DashLike> | null;
  return Boolean(o && typeof o.getSource === 'function' && typeof o.attachSource === 'function');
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

/** As the page itself asks, `like` it is told to: with its address, unless it hides that. */
async function pageAsk(
  url: string,
  range: [number, number] | null,
  like: RequestInit = {},
): Promise<Answer> {
  const headers = { ...(like.headers as object), ...(range && { range: rangeOf(range) }) };
  const stop = new AbortController();
  like.signal?.addEventListener('abort', () => stop.abort());
  const within = (ms: number, what: string) =>
    setTimeout(() => stop.abort(new Error(`${url} ${what}`)), ms);
  let limit = within(ASK_MS, 'did not answer');
  try {
    const r = await fetch(url, { ...like, headers, signal: stop.signal });
    clearTimeout(limit);
    limit = within(LOAD_MS, 'did not come in time');
    // A film that is sent whole is not collected here: the worker reads one as it comes in.
    if (range) await partOnly(r);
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

/** What we ask of Shaka, and which bytes. */
const ours = new WeakMap<ShakaRequest, [number, number] | null>();
/**
 * Shaka takes the speed of the network from what it loads of a film, small pieces too, and
 * picks the picture by it. What goes out under a scheme of our own is not in that.
 */
const SCHEME = 'subbot-';
const plain = (url: string) => url.replace(SCHEME, '');

/** The last of its filters. */
function handOver(_type: number, r: ShakaRequest): void {
  if (ours.has(r)) r.uris = r.uris.map((url) => SCHEME + url);
}

/** What Shaka calls for our scheme: the page asks, with what the filters made of the request. */
function send(uri: string, r: ShakaRequest) {
  const url = plain(uri);
  const range = ours.get(r) ?? null;
  r.uris = [url];
  const { Range, ...headers } = r.headers;
  const credentials = r.allowCrossSiteCredentials ? 'include' : 'same-origin';
  const stop = new AbortController();
  const like = { method: r.method, body: r.body, headers, credentials, signal: stop.signal };
  const promise = pageAsk(url, Range ? range : null, like as RequestInit).then((a) => {
    // As with its own requests, the page's filters for answers do not see this one.
    if (a.status >= 400) throw Object.assign(new Error(`${url} answered ${a.status}`), a);
    const { status, headers = {}, body: data } = a;
    return {
      uri: a.url,
      originalUri: url,
      originalRequest: r,
      status,
      headers,
      data,
      fromCache: true,
    };
  });
  return { promise, abort: async () => stop.abort() };
}

/** Through Shaka's networking engine, and with that the page's filters. */
const shakaAsk =
  (player: ShakaLike): Ask =>
  async (url, range, what) => {
    const net = player.getNetworkingEngine();
    if (!net) throw new Error('the player is gone');
    const { makeRequest, defaultRetryParameters, registerScheme } = net.constructor as unknown as {
      makeRequest: (urls: string[], retry: unknown) => ShakaRequest;
      defaultRetryParameters: () => unknown;
      registerScheme: (scheme: string, plugin: typeof send) => void;
    };
    for (const scheme of ['http', 'https']) registerScheme(SCHEME + scheme, send);
    // Behind the page's, however late those came.
    net.unregisterRequestFilter(handOver);
    net.registerRequestFilter(handOver);
    const request = makeRequest([SCHEME + url], defaultRetryParameters());
    if (range) request.headers.Range = rangeOf(range);
    ours.set(request, range);
    // Its types of request, which the page's filters look at.
    const { promise } = net.request({ list: 0, media: 1, key: 6 }[what], request);
    // The scheme is looked up in this call, as 5.4 does, or after the filters. Those run from
    // here on, and are to see the address.
    request.uris = request.uris.map(plain);
    let r: ShakaResponse;
    try {
      r = await promise;
    } catch (e) {
      const { status } = e as Partial<Answer>;
      if (status) return no(status);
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

/** What each dash.js sent with its last request to each host, and what listens for that. */
const sent = new WeakMap<object, { by: Map<string, RequestInit>; hear: Hear }>();
/** How long to wait for its next one. It asks for a segment every few seconds of playing. */
const HEAR_MS = 20_000;

function sentBy(player: DashLike) {
  const known = sent.get(player);
  if (known) return known;
  const by = new Map<string, RequestInit>();
  const hear: Hear = async (r) => {
    const headers = Object.entries(r.headers ?? {}).filter(([k]) => !/^(range$|cmcd-)/i.test(k));
    by.set(new URL(r.url, location.href).origin, {
      headers: Object.fromEntries(headers),
      credentials: r.credentials === 'include' ? 'include' : 'same-origin',
    });
    return r;
  };
  sent.set(player, { by, hear });
  return { by, hear };
}

/**
 * dash.js makes no requests for others. The page makes them, with the cookies the player is
 * set to send, and when that is not enough with what the player sends the same host next.
 */
const dashAsk =
  (player: DashLike): Ask =>
  async (url, range, what) => {
    const { by, hear } = sentBy(player);
    const { origin } = new URL(url);
    const type = what === 'list' ? 'MPD' : 'MediaSegment';
    const cookies = player.getXHRWithCredentialsForType?.(type);
    const like = by.get(origin);
    const plain: RequestInit = { credentials: cookies ? 'include' : 'same-origin' };
    // A host that wants a header may not even let the page see that it said no.
    const first = await pageAsk(url, range, like ?? plain).catch((e: Error) => e);
    const refused = first instanceof Error || first.status >= 400;
    if (refused && player.addRequestInterceptor) {
      // What was known may be of another film or have run out, and the player's reset() ends
      // the listening. After the page's own again, so what those add is heard.
      if (by.get(origin) === like) {
        by.delete(origin);
        player.removeRequestInterceptor?.(hear);
        player.addRequestInterceptor(hear);
      }
      for (let t = 0; t < HEAR_MS && !by.has(origin); t += 250)
        await new Promise((r) => setTimeout(r, 250));
      if (by.has(origin)) return pageAsk(url, range, by.get(origin));
    }
    if (first instanceof Error) throw first;
    return first;
  };

/** Video.js's own engine. */
interface VhsLike {
  options_?: { withCredentials?: boolean };
  xhr: (options: object, done: (e: Error | null, xhr: XMLHttpRequest) => void) => void;
}

/** With the requests of Video.js's engine: the hooks that a page gave it are called. */
const vhsAsk =
  (vhs: VhsLike): Ask =>
  (url, range, what) =>
    new Promise((resolve, reject) => {
      const list = /\.mpd\b/i.test(url) ? 'dash-manifest' : 'hls-playlist';
      const options = {
        uri: url,
        headers: range ? { Range: rangeOf(range) } : {},
        responseType: what === 'list' ? 'text' : 'arraybuffer',
        requestType: { list, key: 'segment-key', media: 'segment' }[what],
        withCredentials: vhs.options_?.withCredentials,
        timeout: LOAD_MS,
      };
      vhs.xhr(options, (e, { status, responseURL, response }) => {
        if (status) resolve({ status, url: responseURL, body: response });
        else reject(e ?? new Error(`${url} could not be reached`));
      });
    });

/** What is at `path` in `o`, where a name with () is called. Undefined when it leads nowhere. */
function look(o: unknown, path: string): unknown {
  try {
    return path.split('.').reduce((v, step) => {
      const name = step.replace('()', '');
      const of = v as Record<string, () => unknown> | null | undefined;
      return name === step ? of?.[name] : of?.[name]?.();
    }, o);
  } catch {
    return undefined;
  }
}

/** Where players keep the library that feeds them, and pages the one they set up themselves. */
const LIBRARY = [
  'hls',
  'dash',
  'shaka',
  'player',
  // Video.js with dash.js.
  'dash.mediaPlayer',
  // DPlayer.
  'plugins.hls',
  'plugins.dash',
  'plugins.shaka',
  // Vidstack.
  'provider.instance',
  // Clappr.
  'core.activePlayback._hls',
  'core.activePlayback._player',
  // MediaElement.
  'media.hlsPlayer',
  'media.dashPlayer',
  // OpenPlayerJS.
  'getMedia().instance',
  // The media elements of Media Chrome and Video.js 10.
  'api',
  'engine',
  // Shaka's own controls.
  'ui.getControls().getPlayer()',
];

/** Where players tell the address they were given. */
const ADDRESS = [
  // Video.js, Bitmovin, JW Player, THEOplayer.
  'currentSource()',
  'getSource()',
  'getPlaylistItem()',
  'source',
  // Vidstack, and the elements of Media Chrome and Video.js 10.
  'src',
  // ArtPlayer, xgplayer, DPlayer, Clappr.
  'url',
  'config.url',
  'options.video.url',
  'options.source',
];

/** The first address in what one of those has: that, one of a list, or under one of these names. */
function addressIn(of: unknown, base: string): string | undefined {
  if (typeof of === 'string') {
    // Not the page itself, nor what a script made in it.
    const url = of && !/^(blob|data):/.test(of) && URL.canParse(of, base);
    return url ? new URL(of, base).href : undefined;
  }
  if (typeof of !== 'object') return undefined;
  const list = Array.isArray(of)
    ? of
    : ['src', 'file', 'url', 'hls', 'dash', 'progressive', 'sources'].map((name) => look(of, name));
  for (const one of list) {
    const found = addressIn(one, base);
    if (found) return found;
  }
  return undefined;
}

/** Of a list, the one that is on. */
const inUse = (list: unknown) =>
  Array.from((list ?? []) as ArrayLike<TrackLike>).find((t) => t.enabled || t.selected || t.active);

/** The soundtrack a library or a player says is on. */
function soundOf(p: unknown): Sound | undefined {
  let t: TrackLike | null | undefined;
  try {
    if (isHls(p)) t = p.audioTracks?.[p.audioTrack ?? -1];
    else if (isDash(p)) t = p.getCurrentTrackFor?.('audio');
    else if (isShaka(p)) t = inUse(p.getVariantTracks?.());
    else
      t =
        inUse(look(p, 'audioTracks()') ?? look(p, 'audioTracks')) ??
        // Bitmovin, JW Player.
        (look(p, 'getAudio()') as TrackLike) ??
        (look(p, 'getAudioTracks()') as TrackLike[])[look(p, 'getCurrentAudioTrack()') as number];
  } catch {
    // It has no film yet.
  }
  if (!t) return undefined;
  const role = t.audioRoles?.[0] ?? t.roles?.[0];
  return {
    name: t.name || t.label || t.labels?.[0]?.text,
    lang: t.lang || t.language,
    role: typeof role === 'string' ? role : role?.value,
  };
}

interface Stream {
  url?: string | null | undefined;
  kind?: string | null | undefined;
  ask?: Ask | undefined;
  sound?: Sound | undefined;
}

/** What a library plays, and how to ask for it as it does. Null for what is none. */
function libraryOf(p: unknown): Stream | null {
  if (!isHls(p) && !isDash(p) && !isShaka(p)) return null;
  const sound = soundOf(p);
  if (isHls(p)) return { url: p.url, kind: 'hls', ask: p.config?.loader && hlsAsk(p), sound };
  if (isDash(p)) {
    const source = p.getSource();
    const url = typeof source === 'string' ? source : source?.url;
    return { url, kind: 'dash', ask: dashAsk(p), sound };
  }
  const kind = p.getManifestType?.()?.toLowerCase();
  return { url: p.getAssetUri(), kind, ask: shakaAsk(p), sound };
}

/** The custom element that `el` is inside of. */
const hostOf = (el: Element | null | undefined) => (el?.getRootNode?.() as ShadowRoot | null)?.host;

/** What feeds `media`, from the player or from the element. */
function streamOf(media: HTMLMediaElement, player: unknown): Stream {
  const given = libraryOf(player);
  if (given) return given;
  const { baseURI } = media;
  const places = [player, media, hostOf(media)].filter(Boolean);
  const sound = places.map(soundOf).find(Boolean);
  const url = [media.currentSrc, media.src].find((src) => src && !src.startsWith('blob:'));
  if (url) return { url, sound };
  // Last the page's own: the guides of hls.js and Shaka leave it as `hls` and `player` there.
  for (const place of [...places, globalThis])
    for (const path of LIBRARY) {
      const p = look(place, path);
      const el = look(p, 'media') ?? look(p, 'getVideoElement()') ?? look(p, 'getMediaElement()');
      // A player may have another one, for a preview say.
      if (el !== media && hostOf(el as Element) !== media) continue;
      const found = libraryOf(p);
      if (found?.url) return found;
    }
  for (const place of places)
    for (const path of ADDRESS) {
      const url = addressIn(look(place, path), baseURI);
      const vhs = look(place, 'tech_.vhs') as VhsLike | undefined;
      if (url) return { url, ask: vhs && vhsAsk(vhs), sound };
    }
  return { sound };
}

/** `base`: the address of the page. A worker has none that another could start from. */
function specOf(from: string, base: string, { kind, sound }: Stream): SourceSpec {
  const url = new URL(from, base).href;
  const path = url.split(/[?#]/)[0] ?? url;
  if (kind === 'dash' || /\.mpd$/i.test(path)) return { kind: 'dash', url, sound };
  if (kind === 'hls' || /\.m3u8$/i.test(path)) return { kind: 'hls', url, sound };
  return { kind: 'url', url, sound };
}

/** What is playing, to tell a new film from the same one attached again. */
export function sourceOf(media: HTMLMediaElement, player: unknown): string {
  return streamOf(media, player).url || media.currentSrc || media.src;
}

/** Work out how to read the audio of `media` played by `player`. */
export function planFor(media: HTMLMediaElement, player: unknown, override?: string): Plan {
  const credentials = media.crossOrigin === 'use-credentials' ? 'include' : 'same-origin';
  const { baseURI } = media;
  const page: Ask = (url, range) => pageAsk(url, range, { credentials });
  const stream = streamOf(media, player);
  const { url, sound, ask = page } = stream;
  if (override) return { spec: specOf(override, baseURI, { sound }), ask: page };
  if (url) return { spec: specOf(url, baseURI, stream), ask };
  const src = media.currentSrc || media.src;
  if (!src)
    throw new SubbotError('the media element has no source to read audio from', 'no_source');
  // A File the page chose (readable) or a MediaSource (not).
  return { spec: specOf(src, baseURI, stream) };
}
