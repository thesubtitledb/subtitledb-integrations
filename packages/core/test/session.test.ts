import { describe, expect, it, vi } from 'vitest';
import { SubtitleDbClient } from '../src/client.js';
import { createSession } from '../src/session.js';
import { type OnScreen, type SyncRequest, type SyncResult, syncResult } from '../src/sync.js';
import { SYNTHETIC_ID, type TranscribeRequest } from '../src/transcribe.js';
import { bundleSubtitle, movieBundle, stubFetch } from './fixtures.js';

function session(routes: Parameters<typeof stubFetch>[0], opts: Record<string, unknown> = {}) {
  const { fetch, calls } = stubFetch(routes);
  const client = new SubtitleDbClient({ fetch, retries: 0 });
  return {
    calls,
    s: createSession({ client, formats: ['srt'], ...opts }),
  };
}

const BY_IMDB = { match: /by-imdb/, body: movieBundle([bundleSubtitle()]) };
const DOWNLOAD = { match: /\/get\/114415$/, text: '1\n00:00:01,000 --> 00:00:02,000\nhi\n' };

describe('eager resolve, lazy load', () => {
  it('resolving spends exactly one request and fetches no subtitle bytes', async () => {
    // This is the traffic contract for eager loading: attaching a configured player
    // must cost one cacheable JSON request, not a subtitle download per language.
    const { s, calls } = session([BY_IMDB, DOWNLOAD]);
    const r = await s.resolve({ imdbId: 'tt0133093' });

    expect(r.candidates).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(calls.every((c) => !c.url.includes('/get/'))).toBe(true);
  });

  it('load() is what transfers bytes, and only for the chosen track', async () => {
    const { s, calls } = session([BY_IMDB, DOWNLOAD]);
    const r = await s.resolve({ imdbId: 'tt0133093' });
    const pick = r.candidates[0];
    if (!pick) throw new Error('expected a candidate');

    const loaded = await s.load(pick);
    expect(loaded?.text).toContain('00:00:01,000');
    expect(loaded?.format).toBe('srt');
    expect(calls).toHaveLength(2);
  });

  it('autoSelect fetches one track during resolve', async () => {
    const { s, calls } = session([BY_IMDB, DOWNLOAD], { autoSelect: true });
    const r = await s.resolve({ imdbId: 'tt0133093' });

    expect(r.selected?.text).toContain('hi');
    expect(calls).toHaveLength(2);
  });

  it('autoSelect can pin a language and picks nothing when it is absent', async () => {
    const subs = [
      bundleSubtitle({ id: 1, language: 'de' }),
      bundleSubtitle({ id: 2, language: 'en' }),
    ];
    const { s } = session(
      [
        { match: /by-imdb/, body: movieBundle(subs) },
        { match: /\/get\/2$/, text: 'english' },
      ],
      { autoSelect: 'en' },
    );
    const r = await s.resolve({ imdbId: 'tt0133093' });
    expect(r.selected?.candidate.subtitle.id).toBe(2);

    const { s: s2, calls } = session([{ match: /by-imdb/, body: movieBundle(subs) }], {
      autoSelect: 'ja',
    });
    const r2 = await s2.resolve({ imdbId: 'tt0133093' });
    expect(r2.selected).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('asks for a pinned language by name when the list stopped before it', async () => {
    const page = Array.from({ length: 4 }, (_, i) =>
      bundleSubtitle({ id: 10 + i, language: 'ar' }),
    );
    const { s, calls } = session(
      [
        {
          match: /by-imdb.*lang=en/,
          body: movieBundle([bundleSubtitle({ id: 2, language: 'en' })]),
        },
        { match: /by-imdb/, body: movieBundle(page) },
        { match: /\/get\/2$/, text: 'english' },
      ],
      { autoSelect: 'en', limit: 4 },
    );
    const r = await s.resolve({ imdbId: 'tt0133093' });
    expect(r.selected?.candidate.subtitle.id).toBe(2);
    // The other languages stay on offer.
    expect(r.candidates.map((c) => c.subtitle.language)).toEqual(['en', 'ar', 'ar', 'ar', 'ar']);
    expect(calls.filter((c) => c.url.includes('by-imdb'))).toHaveLength(2);
  });
});

describe('caching and repeated attaches', () => {
  it('resolving the same media twice issues one request', async () => {
    const { s, calls } = session([BY_IMDB]);
    await s.resolve({ imdbId: 'tt0133093' });
    await s.resolve({ imdbId: 'tt0133093' });
    expect(calls).toHaveLength(1);
  });

  it('loading the same subtitle twice downloads once', async () => {
    const { s, calls } = session([BY_IMDB, DOWNLOAD]);
    const r = await s.resolve({ imdbId: 'tt0133093' });
    const pick = r.candidates[0];
    if (!pick) throw new Error('expected a candidate');

    await s.load(pick);
    await s.load(pick);
    expect(calls.filter((c) => c.url.includes('/get/'))).toHaveLength(1);
  });

  it('a duplicate resolve for the same media does not abort the first', async () => {
    // Regression. Players emit ready/restart/loadedmetadata in combinations that vary
    // by version, and an adapter may also have a fallback timer. resolve() used to
    // abort unconditionally, so a second trigger for the SAME media killed the
    // in-flight request and reported "not found" for a title that was about to
    // resolve. Caught by the browser end-to-end run against a slow response.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const impl = (async (input: RequestInfo | URL) => {
      await gate;
      if (String(input).includes('by-imdb')) {
        return new Response(JSON.stringify(movieBundle([bundleSubtitle()])), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const s = createSession({
      client: new SubtitleDbClient({ fetch: impl, retries: 0 }),
      formats: ['srt'],
    });

    const first = s.resolve({ imdbId: 'tt0133093' });
    const second = s.resolve({ imdbId: 'tt0133093' });
    release?.();

    const [a, b] = await Promise.all([first, second]);
    expect(a.tier).toBe('explicit-imdb');
    expect(b.tier).toBe('explicit-imdb');
    expect(a.candidates).toHaveLength(1);
    expect(b.candidates).toHaveLength(1);
  });

  it('still cancels the previous resolve when the media really changes', async () => {
    const seen: string[] = [];
    const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seen.push(url);
      if (url.includes('tt0133093')) {
        // Never settles until aborted, standing in for a slow first title.
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      return new Response(JSON.stringify(movieBundle([bundleSubtitle()])), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const s = createSession({
      client: new SubtitleDbClient({ fetch: impl, retries: 0 }),
      formats: ['srt'],
    });

    const stale = s.resolve({ imdbId: 'tt0133093' });
    const fresh = await s.resolve({ imdbId: 'tt1480055' });

    expect(fresh.tier).toBe('explicit-imdb');
    // The superseded resolve degrades to an empty result rather than hanging.
    expect((await stale).candidates).toHaveLength(0);
  });

  it('a different source resolves again', async () => {
    const { s, calls } = session([
      { match: /by-imdb\/tt0133093/, body: movieBundle([bundleSubtitle()]) },
      {
        match: /by-imdb\/tt1480055/,
        body: movieBundle([bundleSubtitle({ id: 7162825 })]),
      },
    ]);
    await s.resolve({ imdbId: 'tt0133093' });
    await s.resolve({ imdbId: 'tt1480055' });
    expect(calls).toHaveLength(2);
  });
});

describe('failure handling', () => {
  it('never throws out of resolve, and reports through onError', async () => {
    const onError = vi.fn();
    const { s } = session([{ match: /by-imdb/, throws: true }], { onError });

    const r = await s.resolve({ imdbId: 'tt0133093' });
    expect(r.candidates).toHaveLength(0);
    expect(r.tier).toBe('manual');
    expect(onError).toHaveBeenCalledOnce();
  });

  it('returns null from load on a failed download rather than breaking the player', async () => {
    const onError = vi.fn();
    const { s } = session([BY_IMDB, { match: /\/get\//, status: 500, body: {} }], { onError });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    const pick = r.candidates[0];
    if (!pick) throw new Error('expected a candidate');

    expect(await s.load(pick)).toBeNull();
    expect(onError).toHaveBeenCalled();
  });

  it('refuses a format nobody listed before it asks for the file', async () => {
    const onError = vi.fn();
    const { s, calls } = session([BY_IMDB, DOWNLOAD], { onError });
    const { candidates } = await s.resolve({ imdbId: 'tt0133093' });
    const [pick] = candidates;
    if (!pick) throw new Error('expected a candidate');
    const as = (format: string) => s.load({ ...pick, subtitle: { ...pick.subtitle, format } });

    expect(await as('smi')).toBeNull();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'download_failed' }));
    expect(calls).toHaveLength(1);
    expect((await as('SRT'))?.text).toContain('hi');
  });

  it('gives a format the page listed as it is stored', async () => {
    const sub = bundleSubtitle({ format: 'sub' });
    const { s } = session([{ ...BY_IMDB, body: movieBundle([sub]) }, DOWNLOAD], {
      formats: ['vtt', 'sub'],
      convertTo: 'vtt',
    });
    const [pick] = (await s.resolve({ imdbId: 'tt0133093' })).candidates;
    expect(pick && (await s.load(pick))).toMatchObject({ format: 'sub' });
  });

  it('spends nothing on an unusable hint', async () => {
    const { s, calls } = session([BY_IMDB]);
    const r = await s.resolve({});
    expect(r.tier).toBe('manual');
    expect(calls).toHaveLength(0);
  });
});

describe('request budget', () => {
  it('stops making requests once the ceiling is reached', async () => {
    // The budget exists because eager loading multiplies traffic across every player
    // on every page.
    const onError = vi.fn();
    const { s, calls } = session([{ match: /by-imdb/, body: movieBundle([bundleSubtitle()]) }], {
      maxRequests: 2,
      onError,
    });

    await s.resolve({ imdbId: 'tt0133093' });
    const before = calls.length;
    await s.resolve({ imdbId: 'tt0111161' });

    expect(calls.length).toBe(before);
    expect(onError).toHaveBeenCalled();
    expect(s.requestCount).toBeLessThanOrEqual(2);
  });

  it('charges a duplicate resolve nothing while the first is still in flight', async () => {
    // Players fire ready, loadstart and loadedmetadata within a few milliseconds of
    // each other, and an adapter resolves on all of them. Single-flight collapses
    // those into one call, so charging each one exhausted the budget before the
    // viewer could pick a subtitle, on a page that had made exactly one search.
    const onError = vi.fn();
    const { s, calls } = session([BY_IMDB, DOWNLOAD], { languages: ['en'], onError });

    const [a, b, c] = await Promise.all([
      s.resolve({ imdbId: 'tt0133093' }),
      s.resolve({ imdbId: 'tt0133093' }),
      s.resolve({ imdbId: 'tt0133093' }),
    ]);

    expect(calls).toHaveLength(1);
    expect(s.requestCount).toBe(2);
    expect(onError).not.toHaveBeenCalled();
    for (const r of [a, b, c]) expect(r.candidates).toHaveLength(1);

    // And the budget it did not spend is still there for the download.
    const pick = a.candidates[0];
    if (!pick) throw new Error('expected a candidate');
    expect(await s.load(pick)).not.toBeNull();
  });

  it('charges every page a limit past 100 can take', async () => {
    // 250 a language is up to three pages, and the ceiling has to hold for all three.
    const tight = session([BY_IMDB], { languages: ['en'], limit: 250, maxRequests: 3 });
    expect((await tight.s.resolve({ imdbId: 'tt0133093' })).candidates).toHaveLength(0);
    expect(tight.calls).toHaveLength(0);

    const room = session([BY_IMDB], { languages: ['en'], limit: 250, maxRequests: 4 });
    expect((await room.s.resolve({ imdbId: 'tt0133093' })).candidates).toHaveLength(1);
    expect(room.s.requestCount).toBe(4);
  });
});

describe('lifecycle', () => {
  it('dispose cancels work and refuses further resolves', async () => {
    const { s } = session([BY_IMDB]);
    await s.resolve({ imdbId: 'tt0133093' });
    s.dispose();
    await expect(s.resolve({ imdbId: 'tt0133093' })).rejects.toThrow(/disposed/);
  });

  it('load after dispose returns null instead of throwing', async () => {
    const { s } = session([BY_IMDB, DOWNLOAD]);
    const r = await s.resolve({ imdbId: 'tt0133093' });
    const pick = r.candidates[0];
    if (!pick) throw new Error('expected a candidate');
    s.dispose();
    expect(await s.load(pick)).toBeNull();
  });
});

describe('client side conversion', () => {
  const SRT_TEXT = '1\n00:00:01,000 --> 00:00:02,000\nhi\n';

  it('converts on load, not on resolve', async () => {
    const { s, calls } = session([BY_IMDB, { match: /\/get\/114415$/, text: SRT_TEXT }], {
      formats: ['vtt'],
      convertTo: 'vtt',
    });

    const r = await s.resolve({ imdbId: 'tt0133093' });
    // The srt candidate survives the format filter because the converter can reach it,
    // and resolving still costs exactly one request with no bytes transferred.
    expect(r.candidates).toHaveLength(1);
    expect(calls).toHaveLength(1);

    const pick = r.candidates[0];
    if (!pick) throw new Error('expected a candidate');
    const loaded = await s.load(pick);
    expect(loaded?.format).toBe('vtt');
    expect(loaded?.convertedFrom).toBe('srt');
    expect(loaded?.text.startsWith('WEBVTT')).toBe(true);
  });

  it('hands over a format the player declared, rather than converting it', async () => {
    // The whole point of `convert`: it converts what this player cannot render, not
    // everything that is not already WebVTT. ArtPlayer parses srt and ass itself, and
    // converting them anyway rewrote its subtitles through a second parser and threw
    // the ass styling away. That is why that adapter shipped `convert` inverted, and
    // why fixing it here is what lets every adapter default it the same way.
    const { s } = session([BY_IMDB, { match: /\/get\/114415$/, text: SRT_TEXT }], {
      formats: ['srt', 'vtt'],
      convertTo: 'vtt',
    });

    const r = await s.resolve({ imdbId: 'tt0133093' });
    const pick = r.candidates[0];
    if (!pick) throw new Error('expected a candidate');

    const loaded = await s.load(pick);
    expect(loaded?.format).toBe('srt');
    expect(loaded?.convertedFrom).toBeUndefined();
    expect(loaded?.text).toBe(SRT_TEXT);
  });

  it('hands over a file with no markup in it but the tags of a cue', async () => {
    const text = `${SRT_TEXT}<i>a</i> <img src=x onerror="b">\n`;
    const { s } = session([BY_IMDB, { match: /\/get\/114415$/, text }], {
      formats: ['srt', 'vtt'],
      convertTo: 'vtt',
    });
    const pick = (await s.resolve({ imdbId: 'tt0133093' })).candidates[0];
    if (!pick) throw new Error('expected a candidate');
    expect((await s.load(pick))?.text).toBe(`${SRT_TEXT}<i>a</i> ‹img src=x onerror="b">\n`);
  });

  it('matches the declared format regardless of case on either side', async () => {
    // `formats` is hand written per adapter and the corpus stores whatever it stored,
    // so SRT and srt arrive here from opposite directions and have to agree.
    const { s } = session([BY_IMDB, { match: /\/get\/114415$/, text: SRT_TEXT }], {
      formats: ['SRT'],
      convertTo: 'vtt',
    });

    const r = await s.resolve({ imdbId: 'tt0133093' });
    const pick = r.candidates[0];
    if (!pick) throw new Error('expected a candidate');

    expect((await s.load(pick))?.format).toBe('srt');
  });

  it('leaves the format filter alone when conversion is off', async () => {
    // Without convertTo a vtt-only player must not be offered the srt it cannot parse.
    const { s } = session([BY_IMDB], { formats: ['vtt'] });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    expect(r.candidates).toHaveLength(0);
    expect(r.unrenderable).toBe(1);
  });

  it('reports a conversion failure instead of handing over an empty track', async () => {
    const onError = vi.fn();
    const { s } = session([BY_IMDB, { match: /\/get\/114415$/, text: 'not a subtitle' }], {
      formats: ['vtt'],
      convertTo: 'vtt',
      onError,
    });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    const pick = r.candidates[0];
    if (!pick) throw new Error('expected a candidate');

    expect(await s.load(pick)).toBeNull();
    expect(onError).toHaveBeenCalled();
  });
});

describe('autoSelect locale and region tolerance', () => {
  const subs = [
    bundleSubtitle({ id: 1, language: 'de' }),
    bundleSubtitle({ id: 2, language: 'en' }),
    bundleSubtitle({ id: 3, language: 'fr' }),
  ];
  const page = { match: /by-imdb/, body: movieBundle(subs) };

  it("'locale' picks the viewer's most preferred available language", async () => {
    vi.stubGlobal('navigator', { languages: ['de-DE', 'en-US'] });
    try {
      const { s } = session([page, { match: /\/get\/1$/, text: 'deutsch' }], {
        autoSelect: 'locale',
      });
      const r = await s.resolve({ imdbId: 'tt0133093' });
      expect(r.selected?.candidate.subtitle.id).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("'locale' falls back to the top candidate when the viewer's language is absent", async () => {
    vi.stubGlobal('navigator', { languages: ['ja'] });
    try {
      // Languages are configured, so those are fetched and ranked; the viewer's
      // Japanese is not among them, so 'locale' takes the top candidate rather than
      // nothing.
      const { s } = session([page, { match: /\/get\/2$/, text: 'x' }], {
        autoSelect: 'locale',
        languages: ['en', 'de'],
      });
      const r = await s.resolve({ imdbId: 'tt0133093' });
      expect(r.selected?.candidate.subtitle.id).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a navigator with no language info degrades to the top candidate', async () => {
    // Node ships a real global navigator, so the SSR/no-language case is a navigator
    // that reports no languages: localeLanguages is empty, the fetch is unfiltered,
    // and the top-ranked candidate is taken rather than nothing.
    vi.stubGlobal('navigator', {});
    try {
      const { s } = session([page, { match: /\/get\/1$/, text: 'x' }], { autoSelect: 'locale' });
      const r = await s.resolve({ imdbId: 'tt0133093' });
      expect(r.selected?.candidate.subtitle.id).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("'locale' asks a pt-BR viewer for pb then pt, and picks pb", async () => {
    vi.stubGlobal('navigator', { languages: ['pt-BR'] });
    try {
      const pt = [
        bundleSubtitle({ id: 4, language: 'pt' }),
        bundleSubtitle({ id: 5, language: 'pb' }),
      ];
      const { s, calls } = session(
        [
          { match: /by-imdb/, body: movieBundle(pt) },
          { match: /\/get\/5$/, text: 'x' },
        ],
        { autoSelect: 'locale' },
      );
      const r = await s.resolve({ imdbId: 'tt0133093' });
      const langs = calls.map((c) => new URL(c.url).searchParams.get('lang')).filter(Boolean);
      expect(langs).toEqual(['pb', 'pt']);
      expect(r.selected?.candidate.subtitle.id).toBe(5);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("'locale' falls back to the base code: an es-MX viewer gets es when there is no ea", async () => {
    vi.stubGlobal('navigator', { languages: ['es-MX'] });
    try {
      const es = [
        bundleSubtitle({ id: 6, language: 'en' }),
        bundleSubtitle({ id: 7, language: 'es' }),
      ];
      const { s } = session(
        [
          { match: /by-imdb/, body: movieBundle(es) },
          { match: /\/get\/7$/, text: 'x' },
        ],
        { autoSelect: 'locale' },
      );
      const r = await s.resolve({ imdbId: 'tt0133093' });
      expect(r.selected?.candidate.subtitle.id).toBe(7);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a pinned regional tag selects its corpus code: pt-BR selects pb, not pt', async () => {
    const pt = [
      bundleSubtitle({ id: 4, language: 'pt' }),
      bundleSubtitle({ id: 5, language: 'pb' }),
    ];
    const { s } = session(
      [
        { match: /by-imdb/, body: movieBundle(pt) },
        { match: /\/get\/5$/, text: 'x' },
      ],
      { autoSelect: 'pt-BR' },
    );
    const r = await s.resolve({ imdbId: 'tt0133093' });
    expect(r.selected?.candidate.subtitle.id).toBe(5);
  });
});

describe('on-device transcription', () => {
  const EMPTY = { match: /by-imdb/, body: movieBundle([]) };
  const media = {} as HTMLMediaElement;
  const vtt = (): Promise<{ text: string; format: 'vtt' }> =>
    Promise.resolve({ text: 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nhi\n', format: 'vtt' });

  it('offers a synthetic candidate when the corpus has nothing and an engine is wired', async () => {
    const transcriber = vi.fn(vtt);
    const { s } = session([EMPTY], { transcribe: true, transcriber });
    const r = await s.resolve({ imdbId: 'tt0133093' });

    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]?.synthetic).toBe(true);
    expect(r.candidates[0]?.subtitle.id).toBe(SYNTHETIC_ID);
  });

  it('warms the engine when the row is offered, and not when it is withheld', async () => {
    const transcriber = Object.assign(vi.fn(vtt), { warm: vi.fn() });
    const { s } = session([EMPTY], { transcribe: { quality: 'fast' }, transcriber });
    await s.resolve({ imdbId: 'tt0133093' });
    expect(transcriber.warm).toHaveBeenCalledWith(expect.objectContaining({ quality: 'fast' }));
    expect(transcriber).not.toHaveBeenCalled();

    const quiet = Object.assign(vi.fn(vtt), { warm: vi.fn() });
    const { s: t } = session([BY_IMDB], { transcribe: true, transcriber: quiet });
    await t.resolve({ imdbId: 'tt0133093' });
    expect(quiet.warm).not.toHaveBeenCalled();
  });

  it('warms the engine while the lookup is out when the row is sure to come', async () => {
    const transcriber = Object.assign(vi.fn(vtt), { warm: vi.fn() });
    const { s } = session([BY_IMDB], { transcribe: { when: 'always' }, transcriber });
    const lookup = s.resolve({ imdbId: 'tt0133093' });
    expect(transcriber.warm).toHaveBeenCalledTimes(1);
    expect((await lookup).candidates.at(-1)?.synthetic).toBe(true);
  });

  it('does not offer one without a transcriber, so a dead row is never shown', async () => {
    const { s } = session([EMPTY], { transcribe: true });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    expect(r.candidates).toHaveLength(0);
  });

  it('does not offer one when transcription is off', async () => {
    const transcriber = vi.fn(vtt);
    const { s } = session([EMPTY], { transcribe: { when: 'off' }, transcriber });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    expect(r.candidates).toHaveLength(0);
  });

  it("the default 'no-match' stays quiet while the corpus has something", async () => {
    const transcriber = vi.fn(vtt);
    const { s } = session([BY_IMDB], { transcribe: true, transcriber });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]?.synthetic).toBeUndefined();
  });

  it("'always' offers it last, after the real candidates", async () => {
    const transcriber = vi.fn(vtt);
    const { s } = session([BY_IMDB], { transcribe: { when: 'always' }, transcriber });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    expect(r.candidates).toHaveLength(2);
    expect(r.candidates[0]?.synthetic).toBeUndefined();
    expect(r.candidates.at(-1)?.synthetic).toBe(true);
  });

  it('load() hands the player to the engine, which reads a manifest the element does not know', async () => {
    const transcriber = vi.fn(vtt);
    const { s } = session([EMPTY], { transcribe: true, transcriber });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    const syn = r.candidates[0];
    if (!syn) throw new Error('expected a synthetic candidate');
    const player = { getSource: () => 'https://x.test/a.mpd' };
    await s.load(syn, { media, player });
    expect(transcriber).toHaveBeenCalledWith(expect.objectContaining({ media, player }));
  });

  it('load() transcribes the synthetic candidate through the wired engine', async () => {
    const transcriber = vi.fn(vtt);
    const { s, calls } = session([EMPTY], { transcribe: true, transcriber });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    const syn = r.candidates[0];
    if (!syn) throw new Error('expected a synthetic candidate');

    const loaded = await s.load(syn, { media });
    expect(loaded?.format).toBe('vtt');
    expect(loaded?.text).toContain('WEBVTT');
    expect(transcriber).toHaveBeenCalledOnce();
    // Transcription never touches the SubtitleDB API, so it costs no download.
    expect(calls.every((c) => !c.url.includes('/get/'))).toBe(true);
  });

  it('caches a transcription so re-selecting the row runs the engine once', async () => {
    const transcriber = vi.fn(vtt);
    const { s } = session([EMPTY], { transcribe: true, transcriber });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    const syn = r.candidates[0];
    if (!syn) throw new Error('expected a synthetic candidate');

    await s.load(syn, { media });
    await s.load(syn, { media });
    expect(transcriber).toHaveBeenCalledOnce();
  });

  it('transcribes the next film again rather than answer with the last one', async () => {
    const transcriber = vi.fn(vtt);
    const { s } = session([EMPTY], { transcribe: true, transcriber });
    const syn = (await s.resolve({ imdbId: 'tt0133093' })).candidates[0];
    if (!syn) throw new Error('expected a synthetic candidate');
    const playing = { currentSrc: 'https://x.test/a.mp4' };
    await s.load(syn, { media: playing as HTMLMediaElement });
    playing.currentSrc = 'https://x.test/b.mp4';
    await s.load(syn, { media: playing as HTMLMediaElement });
    expect(transcriber).toHaveBeenCalledTimes(2);
  });

  it('transcribes again once the viewer listens to another soundtrack', async () => {
    const transcriber = vi.fn(async (_: TranscribeRequest) => vtt());
    const onError = vi.fn();
    const { s } = session([EMPTY], { transcribe: true, transcriber, onError });
    const syn = (await s.resolve({ imdbId: 'tt0133093' })).candidates[0];
    if (!syn) throw new Error('expected a synthetic candidate');
    const again = vi.fn(async () => {
      throw new Error('the player is gone');
    });
    await s.load(syn, { media, again });
    transcriber.mock.calls[0]?.[0].again?.();
    expect(again).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledOnce());
    await s.load(syn, { media });
    expect(transcriber).toHaveBeenCalledTimes(2);
  });

  it('does not report a run that dispose() stopped', async () => {
    const onError = vi.fn();
    const transcriber = vi.fn(
      (req: { signal?: AbortSignal }) =>
        new Promise<{ text: string; format: 'vtt' }>((_, reject) =>
          req.signal?.addEventListener('abort', () => reject(new Error('cancelled'))),
        ),
    );
    const { s } = session([EMPTY], { transcribe: true, transcriber, onError });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    const syn = r.candidates[0];
    if (!syn) throw new Error('expected a synthetic candidate');
    const loading = s.load(syn, { media });
    s.dispose();
    expect(await loading).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it('returns null and reports when there is no media element to read', async () => {
    const onError = vi.fn();
    const transcriber = vi.fn(vtt);
    const { s } = session([EMPTY], { transcribe: true, transcriber, onError });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    const syn = r.candidates[0];
    if (!syn) throw new Error('expected a synthetic candidate');

    expect(await s.load(syn)).toBeNull();
    expect(transcriber).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalled();
  });

  it('autoSelect never chooses the synthetic row, only a real candidate', async () => {
    const transcriber = vi.fn(vtt);
    const { s } = session([BY_IMDB, DOWNLOAD], {
      transcribe: { when: 'always' },
      transcriber,
      autoSelect: true,
    });
    const r = await s.resolve({ imdbId: 'tt0133093' });
    expect(r.selected?.candidate.synthetic).toBeUndefined();
    expect(transcriber).not.toHaveBeenCalled();
  });
});

describe('auto sync', () => {
  const media = { currentSrc: 'https://x.test/a.mp4' } as HTMLMediaElement;
  const moved = (req: SyncRequest, text = 'moved'): SyncResult =>
    syncResult('moved', { ...req, text }, { offsetMs: -4000, confidence: 0.99 });

  /** A subtitle that is on in a player, and what the player was given for it since. */
  async function onScreen(opts: Record<string, unknown>) {
    const { s } = session([BY_IMDB, DOWNLOAD], opts);
    const row = (await s.resolve({ imdbId: 'tt0133093' })).candidates[0];
    const file = row && (await s.load(row, { media }));
    if (!file) throw new Error('expected a subtitle');
    const got: string[] = [];
    const changed = vi.fn();
    const on: OnScreen = s.onScreen(file, { put: () => got.push(on.now.text), changed });
    return { s, file, on, got, changed };
  }

  it('gives the player the first place at once and the last one after it, once a source', async () => {
    const syncer = vi.fn(async (req: SyncRequest) => {
      req.early?.('early');
      return moved(req);
    });
    const onSync = vi.fn();
    const config = { source: 'https://x.test/s', onSync };
    const { s, file, on, got, changed } = await onScreen({ sync: config, syncer });
    const player = {};
    const result = await s.sync(on, { media, player });
    const { text, format } = file;
    expect(syncer.mock.calls[0]?.[0]).toMatchObject({ media, player, text, format, config });
    expect(got).toEqual(['early', 'moved']);
    expect(on.now).toEqual({ ...file, text: 'moved', synced: result });
    expect(changed).toHaveBeenCalledOnce();
    expect(onSync).toHaveBeenCalledExactlyOnceWith(result, on.now);
    expect(await s.sync(on, { media })).toBe(result);
    expect(syncer).toHaveBeenCalledOnce();

    // Another copy of the film: compared as it came, and nothing to do for the player.
    await s.sync(on, { media: { currentSrc: 'https://x.test/b.mp4' } as HTMLMediaElement });
    expect(syncer.mock.calls[1]?.[0]).toMatchObject({ text });
    expect(got).toEqual(['early', 'moved', 'early', 'moved']);
    // Chosen again later, it comes as it was moved.
    expect(s.onScreen(file, { put() {}, changed }).now.text).toBe('moved');
  });

  it('takes the first place back when it is not sure in the end', async () => {
    const { s, file, on, got, changed } = await onScreen({
      syncer: async (req: SyncRequest) => {
        req.early?.('early');
        return syncResult('unsure', req);
      },
    });
    await s.sync(on, { media });
    expect(got).toEqual(['early', file.text]);
    expect(changed).not.toHaveBeenCalled();
  });

  it('keeps lines that were moved when nothing sure is said of another copy', async () => {
    let status: SyncResult['status'] = 'moved';
    const { s, file, on, got } = await onScreen({
      syncer: async (req: SyncRequest) =>
        syncResult(status, status === 'moved' ? { ...req, text: 'moved' } : req),
    });
    for (const says of ['moved', 'unsure', 'other-film', 'failed', 'on-time'] as const) {
      status = says;
      await s.sync(on, { media: { currentSrc: `https://x.test/${says}` } as HTMLMediaElement });
      expect(got).toEqual(says === 'on-time' ? ['moved', file.text] : ['moved']);
    }
  });

  it('gives a player that threw the lines again when it is asked again', async () => {
    const onError = vi.fn();
    const syncer = async (req: SyncRequest) => moved(req);
    const { s, file, on, changed } = await onScreen({ syncer, onError });
    const { put } = on;
    on.put = () => {
      throw new Error('busy');
    };
    await s.sync(on, { media });
    expect(on.now).toBe(file);
    expect(changed).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledOnce();
    on.put = put;
    await s.sync(on, { media });
    expect(on.now.text).toBe('moved');
  });

  it('goes by the last comparison when an advert came in between', async () => {
    const ends: Array<(r: SyncResult) => void> = [];
    const syncer = () => new Promise<SyncResult>((end) => ends.push(end));
    const { s, file, on, got } = await onScreen({ syncer });
    const film = { currentSrc: '' };
    const runs = ['film', 'advert', 'film'].map((src) => {
      film.currentSrc = src;
      return s.sync(on, { media: film as HTMLMediaElement });
    });
    ends[2]?.(syncResult('moved', { ...file, text: 'moved' }));
    await runs[2];
    ends[0]?.(syncResult('on-time', file));
    await runs[0];
    expect(got).toEqual(['moved']);
  });

  it.each([
    [
      'the film changed',
      (_: unknown, film: { currentSrc: string }) => {
        film.currentSrc = 'https://x.test/next.mp4';
      },
    ],
    ['the player is gone', (s: { dispose(): void }) => s.dispose()],
  ])('keeps an answer to itself when %s in the meantime', async (_, happens) => {
    const film = { currentSrc: 'https://x.test/a.mp4' };
    const [onSync, onError] = [vi.fn(), vi.fn()];
    let answer: (r: SyncResult | Promise<SyncResult>) => void = () => {};
    const syncer = () =>
      new Promise<SyncResult>((ok) => {
        answer = ok;
      });
    const { s, on, got } = await onScreen({ sync: { onSync }, syncer, onError });
    const running = s.sync(on, { media: film as HTMLMediaElement });
    happens(s, film);
    answer(moved({ format: 'srt' } as SyncRequest));
    await running;
    expect(got).toEqual([]);
    expect(onSync).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('answers with the file as it came when the engine fails, and tries again', async () => {
    const onError = vi.fn();
    const syncer = vi.fn(async (req: SyncRequest) => moved(req));
    syncer.mockRejectedValueOnce(new Error('no chunk'));
    const onSync = () => {
      throw new Error('the page');
    };
    const { s, file, on } = await onScreen({ syncer, onError, sync: { onSync } });
    expect(await s.sync(on, { media })).toMatchObject({ status: 'failed', text: file.text });
    expect(onError.mock.calls.map(([e]) => e.message)).toEqual(['no chunk', 'the page']);
    expect((await s.sync(on, { media })).status).toBe('moved');
  });

  it('says what is missing rather than throw, and leaves a transcription alone', async () => {
    const { s, on } = await onScreen({});
    const why = async (...args: Parameters<typeof s.sync>) => (await s.sync(...args)).error;
    expect(await why(null, { media })).toMatchObject({ message: 'cannot sync: no subtitle is on' });
    expect(await why(on, {})).toMatchObject({ message: 'cannot sync: no media element' });
    expect(await why(on, { media })).toMatchObject({ message: 'cannot sync: no sync engine' });
    const [early, onSync, onError] = [vi.fn(), vi.fn(), vi.fn()];
    const soon = await onScreen({ syncer: early, sync: { onSync }, onError });
    const empty = { currentSrc: '', src: '' } as HTMLMediaElement;
    expect((await soon.s.sync(soon.on, { media: empty })).error?.message).toContain('no film');
    for (const fn of [early, onSync, onError]) expect(fn).not.toHaveBeenCalled();

    const syncer = vi.fn();
    const own = await onScreen({ syncer });
    const candidate = { ...own.file.candidate, synthetic: true as const };
    const row = own.s.onScreen({ ...own.file, candidate }, { put() {}, changed() {} });
    expect((await own.s.sync(row, { media })).status).toBe('on-time');
    expect(syncer).not.toHaveBeenCalled();
  });
});
