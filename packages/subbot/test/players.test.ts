import { afterEach, describe, expect, it, vi } from 'vitest';
import { planFor } from '../src/players.js';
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
    const dash = { getSource: () => 'a.mpd', on: () => {} };
    expect(planFor(blob, dash).spec).toEqual({ kind: 'dash', url });
  });

  it('reads the manifest of a player, whatever its address looks like', () => {
    const url = 'https://x.test/play?id=7';
    const on = () => {};
    const hls = { url, levels: [], on };
    expect(planFor(blob, hls).spec).toEqual({ kind: 'hls', url });
    // dash.js may have been given the parsed manifest.
    for (const source of [url, { url }])
      expect(planFor(blob, { getSource: () => source, on }).spec).toEqual({ kind: 'dash', url });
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
  /** Its networking engine, whose class makes the requests. */
  class Engine {
    static defaultRetryParameters = () => ({ maxAttempts: 2 });
    static makeRequest = (uris: string[], retryParameters: object) => ({
      uris,
      retryParameters,
      headers: {} as Record<string, string>,
    });
    asked: unknown[] = [];
    constructor(private readonly answer: () => Promise<object>) {}
    request(type: number, r: object) {
      this.asked.push([type, r]);
      return { promise: this.answer() };
    }
  }
  const through = (engine: Engine) => {
    const player = { getAssetUri: () => 'https://x.test/a.mpd', getNetworkingEngine: () => engine };
    const { ask } = planFor(blob, player);
    if (!ask) throw new Error('no way to ask');
    return ask;
  };

  it('has its engine make the request, and leaves it what it loaded', async () => {
    const data = bytes(8);
    const uri = 'https://y.test/1.m4s';
    const engine = new Engine(async () => ({ uri, data: new Uint8Array(data, 2, 4), status: 206 }));
    const answer = await through(engine)('https://x.test/1.m4s', [0, 4], 'media');
    expect(answer).toMatchObject({ status: 206, url: uri });
    expect((answer.body as ArrayBuffer).byteLength).toBe(4);
    expect(answer.body).not.toBe(data);
    await through(engine)('https://x.test/a.mpd', null, 'list');
    await through(engine)('https://x.test/film.key', null, 'key');
    const retryParameters = { maxAttempts: 2 };
    expect(engine.asked).toEqual([
      [1, { uris: ['https://x.test/1.m4s'], retryParameters, headers: { Range: 'bytes=0-3' } }],
      [0, { uris: ['https://x.test/a.mpd'], retryParameters, headers: {} }],
      [6, { uris: ['https://x.test/film.key'], retryParameters, headers: {} }],
    ]);
  });

  it('says what the host answered', async () => {
    const engine = new Engine(() => Promise.reject({ code: 1001, data: ['', 403] }));
    const answer = await through(engine)('https://x.test/1.m4s', null, 'media');
    expect(answer).toMatchObject({ status: 403 });
  });
});

describe('asking as dash.js does', () => {
  steppedClock();
  afterEach(() => vi.unstubAllGlobals());

  type Request = { url: string; headers?: object; credentials?: string };
  /** The player, and a host that answers when `ok` says so. */
  function dash(ok: (init: RequestInit) => boolean, over: object = {}) {
    const sees: Array<(r: Request) => unknown> = [];
    const asked: RequestInit[] = [];
    vi.stubGlobal('location', { href: 'https://site.test/' });
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      asked.push(init);
      const range = (init.headers as Record<string, string> | undefined)?.range;
      return new Response('x', { status: ok(init) ? (range ? 206 : 200) : 403 });
    });
    const player = {
      getSource: () => 'https://x.test/a.mpd',
      on: () => {},
      addRequestInterceptor: (fn: (r: Request) => unknown) => sees.push(fn),
      ...over,
    };
    const { ask } = planFor(blob, player);
    if (!ask) throw new Error('no way to ask');
    return { player, ask, asked, makes: (r: Request) => sees.map((see) => see(r)) };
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

  it('does not take the headers of the last film for those of the next', async () => {
    let film = 'https://x.test/a.mpd';
    const { player, ask, asked, makes } = dash(key, { getSource: () => film });
    makes({ url: 'https://x.test/1.m4s', headers: { 'x-key': 'other' } });
    // Known for this film once asked for; the next one starts without.
    const first = ask('https://x.test/2.m4s', null, 'media');
    await pass(300);
    makes({ url: 'https://x.test/3.m4s', headers: { 'x-key': 'film' } });
    await pass(300);
    expect(await first).toMatchObject({ status: 200 });
    film = 'https://x.test/b.mpd';
    const next = planFor(blob, player).ask?.('https://x.test/b.mpd', null, 'list');
    await pass(300);
    expect(asked.at(-1)?.headers).not.toMatchObject({ 'x-key': 'film' });
    makes({ url: 'https://x.test/b.mpd', headers: { 'x-key': 'film' } });
    await pass(300);
    expect(await next).toMatchObject({ status: 200 });
  });

  it('gives up when the player asks for nothing more', async () => {
    const { ask } = dash(key);
    const answer = ask('https://x.test/a.mpd', null, 'list');
    await pass(30_000);
    expect(await answer).toMatchObject({ status: 403 });
  });
});
