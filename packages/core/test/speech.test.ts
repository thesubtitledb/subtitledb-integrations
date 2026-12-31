import { describe, expect, it, vi } from 'vitest';
import { SubtitleDbClient } from '../src/client.js';
import { createSession } from '../src/session.js';
import { identifySpeech, showOf } from '../src/speech.js';
import type { TranscribeRequest } from '../src/transcribe.js';
import { parseVtt } from '../src/transform.js';
import { bundleSubtitle, movieBundle, stubFetch } from './fixtures.js';

/** An SRT of `n` lines from `t0` ms, `gap` apart. */
function srt(n: number, t0: number, gap: number, word: string): string {
  const ts = (ms: number) => {
    const h = String(Math.floor(ms / 3_600_000)).padStart(2, '0');
    const m = String(Math.floor(ms / 60_000) % 60).padStart(2, '0');
    const s = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
    return `${h}:${m}:${s},${String(ms % 1000).padStart(3, '0')}`;
  };
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    // Uneven gaps, so one offset fits and no other does.
    const start = t0 + i * gap + ((i * 7919) % 1700);
    out.push(`${i + 1}\n${ts(start)} --> ${ts(start + 1500)}\n${word} ${i}\n`);
  }
  return out.join('\n');
}

const MATCH = {
  title: { imdb: 'tt1727587', tmdb_id: 45745, media_type: 'movie', name: 'Sintel', year: 2010 },
  subtitles: [
    {
      language: 'en',
      format: 'srt',
      release_name: '',
      shift_ms: 4000,
      hits: 9,
      download_url: 'https://api.thesubtitledb.org/get/501',
    },
  ],
};
const HEARD = [{ start_ms: 61_000, text: 'What brings you to the land of the gatekeepers' }];
const EN = bundleSubtitle({ id: 501, language: 'en' });
const DE = bundleSubtitle({ id: 777, language: 'de' });

function routes(identify: unknown = MATCH) {
  return [
    { match: /\/v1\/by-cues/, body: identify },
    { match: /\/v1\/by-subid\/501/, body: { ...movieBundle([EN]), subtitle: EN } },
    { match: /\/v1\/by-imdb\/tt1727587/, body: movieBundle([DE]) },
    { match: /\/get\/501$/, text: srt(120, 10_000, 4000, 'line') },
    // The German file's lines start 2.5 s before the English file's, before the shift.
    { match: /\/get\/777$/, text: srt(120, 7_500, 4000, 'zeile') },
  ];
}

function deps(r = routes(), languages: string[] = []) {
  const { fetch, calls } = stubFetch(r);
  const client = new SubtitleDbClient({ fetch, retries: 0 });
  return {
    calls,
    d: { client, languages, budget: () => true, signal: new AbortController().signal },
  };
}

describe('identifySpeech', () => {
  it('posts the heard lines and the spoken language', async () => {
    const { d, calls } = deps();
    await identifySpeech(d, 'en', HEARD);
    const post = calls[0];
    expect(post?.url).toContain('/v1/by-cues');
    expect(post?.init?.method).toBe('POST');
    expect(JSON.parse(String(post?.init?.body))).toEqual({ lang: 'en', cues: HEARD });
  });

  it('shows the spoken-language file, shifted onto the video', async () => {
    const { d } = deps();
    const r = await identifySpeech(d, 'en', HEARD);
    expect(r?.identified).toMatchObject({
      sub_id: 501,
      matched_sub_id: 501,
      shift_ms: 4000,
      name: 'Sintel',
      season: 0,
      episode: 0,
    });
    expect(parseVtt(r?.text ?? '')[0]?.start).toBe(14_000);
  });

  it("shows the viewer's language instead, lined up against the spoken file", async () => {
    const { d } = deps(routes(), ['de-DE']);
    const r = await identifySpeech(d, 'en', HEARD);
    expect(r?.identified).toMatchObject({ sub_id: 777, matched_sub_id: 501, lang: 'de' });
    // 2.5 s behind the English file, which itself moves 4 s: 6.5 s in all.
    expect(Math.abs((r?.identified.shift_ms ?? 0) - 6500)).toBeLessThan(150);
    expect(r?.text).toContain('zeile 0');
  });

  it('asks for early answers, and reads no file for one that is not sure', async () => {
    const early = { hits: 4, sure: (_: unknown, confidence: number) => confidence >= 0.9 };
    const low = deps(routes({ ...MATCH, confidence: 0.8 }));
    expect(await identifySpeech({ ...low.d, early }, 'en', HEARD)).toBeNull();
    expect(low.calls).toHaveLength(1);
    expect(JSON.parse(String(low.calls[0]?.init?.body))).toMatchObject({ min_hits: 4 });
    const high = deps(routes({ ...MATCH, confidence: 0.95 }));
    expect((await identifySpeech({ ...high.d, early }, 'en', HEARD))?.identified.sub_id).toBe(501);
    // An API that does not say how sure it is only answers when it is.
    expect(await identifySpeech({ ...deps().d, early }, 'en', HEARD)).not.toBeNull();
  });

  it('looks an episode up in its show', async () => {
    const title = { ...MATCH.title, media_type: 'tv', season: 1, episode: 2 };
    const { d, calls } = deps(routes({ ...MATCH, title }), ['de']);
    const r = await identifySpeech(d, 'en', HEARD);
    expect(r?.identified).toMatchObject({ season: 1, episode: 2, lang: 'de' });
    expect(calls.some((c) => c.url.includes('/by-imdb/tt1727587/season/1/episode/2'))).toBe(true);
  });

  it('falls back to the spoken file when the viewer language has none', async () => {
    const r0 = routes().map((x) =>
      /by-imdb/.test(String(x.match)) ? { ...x, body: movieBundle([]) } : x,
    );
    const { d } = deps(r0, ['ja']);
    const r = await identifySpeech(d, 'en', HEARD);
    expect(r?.identified.sub_id).toBe(501);
  });

  const SHOW = { imdb: 'tt0182576', tmdb_id: 1434, media_type: 'tv', name: 'A show', year: 1999 };
  const ep = (episode: number, imdb = SHOW.imdb) => ({ ...SHOW, imdb, season: 1, episode });

  it('tells the show when only that is known, from either form of the answer', async () => {
    const none = { title: null, subtitles: [] };
    expect(showOf({ ...none, candidates: [ep(3), ep(4)] })).toEqual(SHOW);
    expect(showOf({ title: SHOW, subtitles: [], candidates: [ep(3), ep(4)] })).toEqual(SHOW);
    expect(showOf({ ...none, candidates: [ep(3), ep(4, 'tt0000009')] })).toBeNull();
    expect(showOf({ ...none, candidates: [MATCH.title] })).toBeNull();
    expect(showOf(none)).toBeNull();
    const { d, calls } = deps(routes({ ...none, candidates: [ep(3), ep(4)] }));
    const show = vi.fn();
    expect(
      await identifySpeech({ ...d, early: { hits: 4, sure: () => true, show } }, 'en', HEARD),
    ).toBeNull();
    expect(show).toHaveBeenCalledExactlyOnceWith(SHOW);
    expect(calls).toHaveLength(1);
  });

  it('takes the file two episodes share, and looks for no other language of an unknown one', async () => {
    const { d, calls } = deps(routes({ ...MATCH, title: SHOW }), ['de']);
    const show = vi.fn();
    const r = await identifySpeech(
      { ...d, early: { hits: 4, sure: () => true, show } },
      'en',
      HEARD,
    );
    expect(r?.identified).toMatchObject({
      show: true,
      imdb_id: SHOW.imdb,
      sub_id: 501,
      episode: 0,
    });
    expect(show).not.toHaveBeenCalled();
    expect(calls.some((c) => c.url.includes('/by-imdb/'))).toBe(false);
  });

  it('answers null on no match, with no other request', async () => {
    const { d, calls } = deps(routes({ title: null, subtitles: [], candidates: [MATCH.title] }));
    expect(await identifySpeech(d, 'en', HEARD)).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe('the session hands the engine its lookup', () => {
  const EMPTY = { match: /by-imdb\/tt0133093/, body: movieBundle([]) };
  const media = {} as HTMLMediaElement;

  async function run(transcribe: unknown, r = [EMPTY, ...routes()]) {
    const { fetch } = stubFetch(r);
    const client = new SubtitleDbClient({ fetch, retries: 0 });
    let seen: TranscribeRequest | undefined;
    const transcriber = vi.fn(async (req: TranscribeRequest) => {
      seen = req;
      const hit = await req.identify?.('en', HEARD);
      return hit ?? { text: 'WEBVTT\n', format: 'vtt' as const };
    });
    const s = createSession({ client, formats: ['vtt'], transcribe, transcriber });
    const res = await s.resolve({ imdbId: 'tt0133093' });
    const syn = res.candidates.find((c) => c.synthetic);
    if (!syn) throw new Error('expected the transcription row');
    return { loaded: await s.load(syn, { media }), seen };
  }

  it('by default, and the corpus file it finds is what loads', async () => {
    const { loaded, seen } = await run(true);
    expect(typeof seen?.identify).toBe('function');
    expect(loaded?.identified?.sub_id).toBe(501);
  });

  it('not when identify is off, or when translating', async () => {
    expect((await run({ identify: false })).seen?.identify).toBeUndefined();
    expect((await run({ task: 'translate' })).seen?.identify).toBeUndefined();
  });

  it('a failed lookup is reported and answers null', async () => {
    const onError = vi.fn();
    const { fetch } = stubFetch([EMPTY, { match: /by-cues/, status: 500, body: {} }]);
    const client = new SubtitleDbClient({ fetch, retries: 0 });
    let hit: unknown = 'unset';
    const transcriber = vi.fn(async (req: TranscribeRequest) => {
      hit = await req.identify?.('en', HEARD);
      return { text: 'WEBVTT\n', format: 'vtt' as const };
    });
    const s = createSession({ client, formats: ['vtt'], transcribe: true, transcriber, onError });
    const res = await s.resolve({ imdbId: 'tt0133093' });
    const syn = res.candidates.find((c) => c.synthetic);
    if (!syn) throw new Error('expected the transcription row');
    await s.load(syn, { media });
    expect(hit).toBeNull();
    expect(onError).toHaveBeenCalled();
  });
});
