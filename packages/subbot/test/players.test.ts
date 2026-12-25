import { afterEach, describe, expect, it, vi } from 'vitest';
import { planFor, sourceOf } from '../src/players.js';
import { pass, steppedClock } from './clock.js';

const media = (src: string) =>
  ({ currentSrc: src, src, baseURI: 'https://x.test/w/' }) as unknown as HTMLMediaElement;
const blob = media('blob:https://x.test/1');
const bytes = (n: number) => new Uint8Array(n).buffer;

describe('planFor', () => {
  it('reads a plain element from its own source, by extension', () => {
    const spec = (src: string) => planFor(media(src), null).spec;
    expect(spec('https://x.test/a.mp4')).toEqual({ kind: 'url', url: 'https://x.test/a.mp4' });
    expect(spec('https://x.test/a.m3u8?t=1').kind).toBe('hls');
    expect(spec('https://x.test/a.mpd').kind).toBe('dash');
    expect(spec('blob:https://x.test/1').kind).toBe('url');
  });

  it('throws no_source for an element with nothing to read', () => {
    expect(() => planFor(media(''), null)).toThrow(expect.objectContaining({ code: 'no_source' }));
  });

  it('prefers the override', () => {
    const { spec } = planFor(blob, null, 'https://x.test/cors/a.mp4');
    expect(spec).toEqual({ kind: 'url', url: 'https://x.test/cors/a.mp4' });
  });

  it('makes an address full, since a worker has no page to start from', () => {
    const url = 'https://x.test/w/a.mpd';
    expect(planFor(blob, null, 'a.mpd').spec).toEqual({ kind: 'dash', url });
    const dash = { getSource: () => 'a.mpd', attachSource: () => {} };
    expect(planFor(blob, dash).spec).toEqual({ kind: 'dash', url });
  });

  it('reads the manifest of a player, whatever its address looks like', () => {
    const url = 'https://x.test/play?id=7';
    const on = () => {};
    const hls = { url, levels: [], on };
    expect(planFor(blob, hls).spec).toEqual({ kind: 'hls', url });
    // dash.js may have been given the parsed manifest.
    for (const source of [url, { url }])
      expect(planFor(blob, { getSource: () => source, attachSource: on }).spec).toEqual({
        kind: 'dash',
        url,
      });
    const shaka = (type: string | null) => ({
      getAssetUri: () => url,
      getManifestType: () => type,
      getNetworkingEngine: () => null,
    });
    expect(planFor(blob, shaka('HLS')).spec.kind).toBe('hls');
    expect(planFor(blob, shaka('DASH')).spec.kind).toBe('dash');
    expect(planFor(blob, shaka(null)).spec.kind).toBe('url');
  });
});

describe('a player with a stream library inside', () => {
  const url = 'https://x.test/play?id=7';
  const nothing = () => {};
  const hls = {
    url,
    levels: [],
    on: nothing,
    media: blob,
    audioTracks: [
      { name: 'Original', lang: 'en' },
      { name: 'Doblaje', lang: 'es' },
    ],
    audioTrack: 1,
  };

  it.each<[string, object]>([
    ['ArtPlayer', { hls }],
    ['DPlayer', { plugins: { hls } }],
    ['Vidstack', { provider: { instance: hls } }],
    ['Clappr', { core: { activePlayback: { _hls: hls } } }],
    ['MediaElement', { media: { hlsPlayer: hls } }],
    ['OpenPlayerJS', { getMedia: () => ({ instance: hls }) }],
    ['a media element of Media Chrome', { api: hls }],
  ])('is read through that: %s', (_, player) => {
    const sound = { name: 'Doblaje', lang: 'es' };
    expect(planFor(blob, player).spec).toEqual({ kind: 'hls', url, sound });
    expect(sourceOf(blob, player)).toBe(url);
  });

  it('is found from the element too, and from the one that is wrapped round it', () => {
    const video = { ...blob } as HTMLMediaElement & { hls?: object };
    video.hls = { ...hls, media: video };
    expect(planFor(video, null).spec).toMatchObject({ kind: 'hls', url });
    const inner = { ...blob, getRootNode: () => ({ host: { src: 'film.m3u8' } }) };
    expect(planFor(inner as unknown as HTMLMediaElement, null).spec).toMatchObject({
      kind: 'hls',
      url: 'https://x.test/w/film.m3u8',
    });
  });

  it('is found in the page, for an element or a player that knows nothing of it', () => {
    for (const name of ['hls', 'player']) {
      vi.stubGlobal(name, { ...hls, media: blob });
      expect(planFor(blob, { source: blob.src }).spec).toMatchObject({ kind: 'hls', url });
      vi.unstubAllGlobals();
    }
  });

  it('is not read through one that plays in another element, a preview say', () => {
    const other = { ...hls, media: media('blob:https://x.test/2') };
    expect(planFor(blob, { hls: other }).spec).toMatchObject({ kind: 'url', url: blob.src });
    // Nor when the element has an address of its own.
    const plain = media('https://x.test/a.mp4');
    expect(planFor(plain, { hls: { ...hls, media: plain } }).spec.kind).toBe('url');
  });
});

describe('a player that only tells the address it was given', () => {
  const src = '/film/master.m3u8';
  const on = () => {};
  const list = [
    { label: 'Original', language: 'en', enabled: false },
    { label: 'Doblaje', language: 'es', enabled: true },
  ];

  it.each<[string, object]>([
    ['Video.js', { currentSource: () => ({ src, type: 'x' }), audioTracks: () => list }],
    [
      'Bitmovin',
      { on, getSource: () => ({ hls: src }), getAudio: () => ({ lang: 'es', label: 'Doblaje' }) },
    ],
    [
      'JW Player',
      {
        getPlaylistItem: () => ({ sources: [{ file: src }] }),
        getAudioTracks: () => list,
        getCurrentAudioTrack: () => 1,
      },
    ],
    ['THEOplayer', { source: { sources: [{ src }] }, audioTracks: list }],
    ['Vidstack', { src: [{ src }], audioTracks: [{ ...list[1], selected: true }] }],
    ['xgplayer', { config: { url: src }, audioTracks: list }],
    ['DPlayer', { options: { video: { url: src } }, audioTracks: list }],
    ['Clappr', { options: { source: src }, audioTracks: list }],
  ])('is read from there, with the soundtrack that is on: %s', (_, player) => {
    expect(planFor(blob, player)).toEqual({
      spec: {
        kind: 'hls',
        url: 'https://x.test/film/master.m3u8',
        sound: { name: 'Doblaje', lang: 'es' },
      },
      ask: expect.any(Function),
    });
  });

  it('is left alone when all it has is what the script made', () => {
    // Plyr answers with the element's own address.
    expect(planFor(blob, { source: blob.src }).spec).toMatchObject({ kind: 'url', url: blob.src });
  });

  it('has the requests of Video.js made by its own engine, with the hooks of the page', async () => {
    const asked: object[] = [];
    const xhr = (options: { uri: string }, done: (e: Error | null, r: object) => void) => {
      asked.push(options);
      const status = options.uri.endsWith('gone.ts') ? 0 : 206;
      done(null, { status, responseURL: options.uri, response: bytes(4) });
    };
    const vhs = { xhr, options_: { withCredentials: true } };
    const { ask } = planFor(blob, { currentSource: () => ({ src }), tech_: { vhs } });
    const url = 'https://x.test/1.ts';
    expect(await ask?.(url, [0, 4], 'media')).toMatchObject({ status: 206, url });
    await ask?.('https://x.test/film.mpd', null, 'list');
    expect(asked).toMatchObject([
      { uri: url, headers: { Range: 'bytes=0-3' }, requestType: 'segment', withCredentials: true },
      { requestType: 'dash-manifest', responseType: 'text' },
    ]);
    await expect(ask?.('https://x.test/gone.ts', null, 'media')).rejects.toThrow('not be reached');
  });
});

it('tells the soundtrack that is on, as dash.js and Shaka do', () => {
  const dash = {
    getSource: () => 'a.mpd',
    attachSource: () => {},
    getCurrentTrackFor: () => ({
      lang: 'en',
      labels: [{ text: 'Critics' }],
      roles: [{ value: 'commentary' }],
    }),
  };
  const critics = { name: 'Critics', lang: 'en', role: 'commentary' };
  expect(planFor(blob, dash).spec.sound).toEqual(critics);
  const shaka = {
    getAssetUri: () => 'a.mpd',
    getNetworkingEngine: () => null,
    getVariantTracks: () => [
      { active: false, language: 'es' },
      { active: true, language: 'en', label: 'Critics', audioRoles: ['commentary'] },
    ],
  };
  expect(planFor(blob, shaka).spec.sound).toEqual(critics);
  // Before it is given a film dash.js throws.
  const early = () => {
    throw new Error('not initialised');
  };
  expect(planFor(blob, { ...dash, getCurrentTrackFor: early }).spec.sound).toBeUndefined();
});

describe('asking for a plain file', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('is done by the page, and not for a film that would come whole', async () => {
    const { ask } = planFor(media('https://x.test/a.mp4'), null);
    const whole = (length: string) => () =>
      Promise.resolve(new Response('film', { headers: { 'content-length': length } }));
    vi.stubGlobal('fetch', async (_url: string, { headers }: { headers: { range: string } }) =>
      headers.range === 'bytes=0-3' ? new Response('film', { status: 206 }) : whole('4')(),
    );
    expect(await ask?.('https://x.test/a.mp4', [0, 4], 'media')).toMatchObject({ status: 206 });
    vi.stubGlobal('fetch', async () => new Response('film'));
    await expect(ask?.('https://x.test/a.mp4', [0, 4], 'media')).rejects.toThrow('no byte ranges');
    vi.stubGlobal('fetch', whole('4000000000'));
    await expect(ask?.('https://x.test/a.mp4', [0, 4], 'media')).rejects.toThrow('no byte ranges');
    // A file the page chose is read where it is.
    expect(planFor(blob, null).ask).toBeUndefined();
  });
});

describe('asking through hls.js', () => {
  /** What its loaders were asked for. Each answers with `answer`. */
  function hls(answer: (to: Record<string, (x: object) => void>) => void, own: string[] = []) {
    const asked: Array<[string, object]> = [];
    const named = (name: string) => [
      name,
      class {
        load(what: object, _how: object, to: Record<string, (x: object) => void>) {
          asked.push([name, what]);
          answer(to);
        }
      },
    ];
    const config = Object.fromEntries(['loader', ...own].map(named));
    const player = { url: 'https://x.test/a.m3u8', levels: [], on: () => {}, config };
    const { ask } = planFor(blob, player);
    if (!ask) throw new Error('no way to ask');
    return { ask, asked };
  }

  it('uses its loader, and calls each request what the player calls it', async () => {
    const url = 'https://y.test/a.m3u8';
    const { ask, asked } = hls((to) => to.onSuccess?.({ url, data: bytes(3) }));
    expect(await ask('https://x.test/a.m3u8', null, 'list')).toMatchObject({ status: 200, url });
    expect(await ask('https://x.test/1.ts', [10, 13], 'media')).toMatchObject({ status: 206 });
    await ask('https://x.test/sound.m3u8', null, 'list');
    await ask('https://x.test/film.key', null, 'key');
    const text = { headers: {}, responseType: 'text' };
    const data = { headers: {}, responseType: 'arraybuffer' };
    const range = { rangeStart: 10, rangeEnd: 13 };
    expect(asked.map(([, what]) => what)).toEqual([
      { ...text, url: 'https://x.test/a.m3u8', type: 'manifest' },
      { ...data, url: 'https://x.test/1.ts', type: 'media-fragment', ...range },
      { ...text, url: 'https://x.test/sound.m3u8', type: 'level' },
      { ...data, url: 'https://x.test/film.key', type: 'key' },
    ]);
  });

  it('uses the loaders the page gave it for each', async () => {
    const { ask, asked } = hls((to) => to.onSuccess?.({ data: '' }), ['pLoader', 'fLoader']);
    await ask('https://x.test/a.m3u8', null, 'list');
    await ask('https://x.test/1.ts', null, 'media');
    await ask('https://x.test/film.key', null, 'key');
    expect(asked.map(([by]) => by)).toEqual(['pLoader', 'fLoader', 'loader']);
  });

  it('says what the host answered, or that it did not', async () => {
    const no = hls((to) => to.onError?.({ code: 403 }));
    expect(await no.ask('https://x.test/1.ts', null, 'media')).toMatchObject({ status: 403 });
    const gone = hls((to) => to.onError?.({ code: 0 }));
    await expect(gone.ask('https://x.test/1.ts', null, 'media')).rejects.toThrow('not be reached');
  });
});

describe('asking through Shaka', () => {
  afterEach(() => vi.unstubAllGlobals());

  type Request = { uris: string[]; headers: Record<string, string> };
  type Filter = (type: number, r: Request) => unknown;
  type Plugin = (uri: string, r: Request) => { promise: Promise<object> };

  /**
   * Its networking engine: the page's filters one after the other, then the plugin of the
   * scheme, which is looked up before them, as 5.4 does, or after.
   */
  class Engine {
    static schemes = new Map<string, Plugin>();
    static registerScheme = (name: string, plugin: Plugin) => Engine.schemes.set(name, plugin);
    static defaultRetryParameters = () => ({ maxAttempts: 2 });
    static makeRequest = (uris: string[]): Request => ({ uris, headers: {} });
    private readonly filters = new Set<Filter>();
    registerRequestFilter = (f: Filter) => this.filters.add(f);
    unregisterRequestFilter = (f: Filter) => this.filters.delete(f);
    constructor(private readonly early: boolean) {}
    request(type: number, r: Request) {
      const plugin = () => Engine.schemes.get(new URL(r.uris[0] as string).protocol.slice(0, -1));
      const found = this.early ? plugin() : undefined;
      const go = async () => {
        for (const f of this.filters) await f(type, r);
        return (found ?? plugin())?.(r.uris[0] as string, r).promise;
      };
      return { promise: Promise.resolve().then(go) };
    }
  }

  /** The player, with a page that signs addresses, and what its host was asked for. */
  function through(early: boolean, status = 206) {
    const engine = new Engine(early);
    const seen: unknown[] = [];
    engine.registerRequestFilter((type, r) => {
      seen.push([type, r.uris[0], r.headers.Range]);
      r.headers['x-key'] = 'film';
      r.uris = [`${r.uris[0]}?signed`];
    });
    // What goes this way is taken for the speed of the network.
    Engine.registerScheme('https', () => ({ promise: Promise.reject(new Error('counted')) }));
    const asked: Array<[string, RequestInit]> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      asked.push([url, init]);
      return new Response(status < 400 ? 'film' : 'no key', { status });
    });
    const player = { getAssetUri: () => 'https://x.test/a.mpd', getNetworkingEngine: () => engine };
    const { ask } = planFor(blob, player);
    if (!ask) throw new Error('no way to ask');
    return { ask, seen, asked };
  }

  it.each([
    ['before', true],
    ['after', false],
  ])('has the page filter the request, looked up %s, and it is not counted', async (_, early) => {
    const { ask, seen, asked } = through(early);
    const answer = await ask('https://x.test/1.m4s', [0, 4], 'media');
    expect(answer.status).toBe(206);
    expect(new TextDecoder().decode(answer.body as ArrayBuffer)).toBe('film');
    await ask('https://x.test/a.mpd', null, 'list');
    await ask('https://x.test/film.key', null, 'key');
    expect(seen).toEqual([
      [1, 'https://x.test/1.m4s', 'bytes=0-3'],
      [0, 'https://x.test/a.mpd', undefined],
      [6, 'https://x.test/film.key', undefined],
    ]);
    expect(asked[0]).toMatchObject([
      'https://x.test/1.m4s?signed',
      { headers: { 'x-key': 'film', range: 'bytes=0-3' }, credentials: 'same-origin' },
    ]);
    expect(asked[1]).toMatchObject([
      'https://x.test/a.mpd?signed',
      { headers: { 'x-key': 'film' } },
    ]);
  });

  it('says what the host answered', async () => {
    const answer = await through(true, 403).ask('https://x.test/1.m4s', null, 'media');
    expect(answer).toMatchObject({ status: 403 });
  });
});

describe('asking as dash.js does', () => {
  steppedClock();
  afterEach(() => vi.unstubAllGlobals());

  type Request = { url: string; headers?: object; credentials?: string };
  /** The player, and a host that answers when `ok` says so. */
  function dash(ok: (init: RequestInit) => boolean, over: object = {}) {
    const sees = new Set<(r: Request) => unknown>();
    const asked: RequestInit[] = [];
    vi.stubGlobal('location', { href: 'https://site.test/' });
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      asked.push(init);
      const range = (init.headers as Record<string, string> | undefined)?.range;
      return new Response('x', { status: ok(init) ? (range ? 206 : 200) : 403 });
    });
    const player = {
      getSource: () => 'https://x.test/a.mpd',
      attachSource: () => {},
      addRequestInterceptor: (fn: (r: Request) => unknown) => sees.add(fn),
      removeRequestInterceptor: (fn: (r: Request) => unknown) => sees.delete(fn),
      reset: () => sees.clear(),
      ...over,
    };
    const { ask } = planFor(blob, player);
    if (!ask) throw new Error('no way to ask');
    return { player, ask, asked, makes: (r: Request) => [...sees].map((see) => see(r)) };
  }
  const key = (init: RequestInit) => (init.headers as Record<string, string>)['x-key'] === 'film';

  it('sends the cookies the player is set to send', async () => {
    const { ask, asked } = dash((i) => i.credentials === 'include', {
      getXHRWithCredentialsForType: (type: string) => type === 'MPD',
    });
    expect(await ask('https://x.test/a.mpd', null, 'list')).toMatchObject({ status: 200 });
    expect(asked).toHaveLength(1);
  });

  it('waits for its next request to that host when refused, and sends the same headers', async () => {
    const { ask, asked, makes } = dash(key);
    const answer = ask('https://x.test/1.m4s', [0, 4], 'media');
    await pass(3000);
    // To another host: none of our business there.
    makes({ url: 'https://ads.test/9.m4s', headers: { 'x-key': 'ads' } });
    await pass(3000);
    expect(asked).toHaveLength(1);
    makes({ url: 'https://x.test/9.m4s', headers: { 'x-key': 'film', Range: 'bytes=9-10' } });
    await pass(300);
    expect(await answer).toMatchObject({ status: 206 });
    expect(asked[1]?.headers).toEqual({ 'x-key': 'film', range: 'bytes=0-3' });
    // Known from here on.
    await ask('https://x.test/2.m4s', null, 'media');
    expect(asked).toHaveLength(3);
  });

  it('listens again when what it knows is refused, a new key after a reset() say', async () => {
    let now = 'film';
    const { ask, asked, makes, player } = dash((init) => {
      return (init.headers as Record<string, string>)['x-key'] === now;
    });
    const first = ask('https://x.test/1.m4s', null, 'media');
    await pass(300);
    makes({ url: 'https://x.test/2.m4s', headers: { 'x-key': 'film' } });
    await pass(300);
    expect(await first).toMatchObject({ status: 200 });
    now = 'next';
    player.reset();
    // Both of a window.
    const next = [3, 4].map((n) => ask(`https://x.test/${n}.m4s`, null, 'media'));
    await pass(300);
    makes({ url: 'https://x.test/5.m4s', headers: { 'x-key': 'next' } });
    await pass(300);
    expect(await Promise.all(next)).toMatchObject([{ status: 200 }, { status: 200 }]);
    expect(asked).toHaveLength(6);
  });

  it('gives up when the player asks for nothing more', async () => {
    const { ask } = dash(key);
    const answer = ask('https://x.test/a.mpd', null, 'list');
    await pass(30_000);
    expect(await answer).toMatchObject({ status: 403 });
  });
});
