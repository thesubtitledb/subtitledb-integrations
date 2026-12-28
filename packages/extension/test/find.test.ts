import { RATE } from '@subtitledb/subbot/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Ears, findBySound, type Progress } from '../src/find.js';
import type { Sound } from '../src/sound.js';

/** One line every five seconds, of ten words nobody else says. */
const line = (n: number) =>
  Array.from({ length: 10 }, (_, i) => `w${String.fromCharCode(97 + i)}x${n}`).join(' ');

/** `seconds` of a film, all of it speech. */
function film(seconds: number): Sound & { reads: number } {
  return {
    reads: 0,
    async read(at, size) {
      this.reads++;
      const n = Math.min(size, seconds - at);
      if (n <= 0) return null;
      return { at, pcm: new Int16Array(n * RATE).fill(1000), last: at + n >= seconds };
    },
    close() {},
  };
}

const asr: Ears = {
  up: true,
  hear: () => {},
  ears: Promise.resolve(),
  early: Promise.resolve(),
  ready: Promise.resolve(),
  listen: async (pcm, t0) => {
    const spans: Array<[number, number]> = [];
    for (let t = Math.ceil(t0 / 5) * 5; t < t0 + pcm.length / RATE; t += 5)
      spans.push([t + 0.2, Math.min(t + 4, t0 + pcm.length / RATE)]);
    return spans;
  },
  transcribe: async (pcm, t0) => {
    const segments = [];
    const end = t0 + pcm.length / RATE;
    for (let t = Math.ceil(t0 / 5) * 5; t + 4 <= end + 0.01; t += 5)
      segments.push({ t0: t + 0.2, t1: t + 4, text: line(t / 5), nsp: 0, p: 0.9 });
    return { segments, lang: 'en', ms: 1 };
  },
};

const stamp = (s: number) => new Date(s * 1000).toISOString().slice(11, 23);
const vtt = (text: (n: number) => string) =>
  `WEBVTT\n\n${Array.from({ length: 60 }, (_, n) => `${stamp(n * 5)} --> ${stamp(n * 5 + 4)}\n${text(n)}\n`).join('\n')}`;

/** The API: one file, `match` once `after` lookups came to nothing. */
function api({ after = 0, episode = 0, text = line }) {
  const calls = { asked: 0 };
  const sub = {
    id: 7,
    language: 'en',
    format: 'vtt',
    download_url: 'https://api.thesubtitledb.org/get/7',
  };
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/by-cues')) {
      if (calls.asked++ < after) return Response.json({ title: null, subtitles: [] });
      return Response.json({
        title: { imdb: 'tt0000007', name: 'Seven', ...(episode && { season: 1, episode }) },
        subtitles: [{ ...sub, shift_ms: 0 }],
      });
    }
    if (url.includes('/get/'))
      return new Response(vtt(text), { headers: { 'content-type': 'text/vtt' } });
    return Response.json({
      title: { imdb_id: 'tt0000007', name: 'Seven' },
      subtitle: sub,
      subtitles: { items: [sub], total: 1 },
    });
  });
  return calls;
}

const options = (over = {}) => ({
  spoken: '',
  languages: ['en'],
  signal: new AbortController().signal,
  onProgress: () => {},
  ...over,
});

afterEach(() => vi.unstubAllGlobals());

describe('findBySound', () => {
  it('names a film as soon as a lookup does, and hears no more of it', async () => {
    const calls = api({});
    const sound = film(600);
    const got = await findBySound(sound, asr, options());
    expect(got?.identified).toMatchObject({ imdb_id: 'tt0000007', name: 'Seven', lang: 'en' });
    expect(calls.asked).toBe(1);
    expect(sound.reads).toBeLessThan(6);
  });

  it('asks again with more words, and gives up in the end', async () => {
    const calls = api({ after: 99 });
    expect(await findBySound(film(600), asr, options())).toBeNull();
    expect(calls.asked).toBe(4);
  });

  it('takes an episode only when it goes on like its file', async () => {
    api({ episode: 3 });
    const got = await findBySound(film(600), asr, options());
    expect(got?.identified).toMatchObject({ season: 1, episode: 3 });

    // The same opening, then other words: another episode of the show.
    api({ episode: 3, text: (n) => (n < 6 ? line(n) : 'something else is said from here on') });
    expect(await findBySound(film(600), asr, options())).toBeNull();
  });

  it('tells what it is doing on the way', async () => {
    api({ after: 1, episode: 3 });
    const told: Progress[] = [];
    await findBySound(film(600), asr, options({ onProgress: (p: Progress) => told.push(p) }));
    const doing = told.map((p) => p.doing);
    expect(doing.indexOf('hear')).toBeLessThan(doing.indexOf('ask'));
    expect(doing.indexOf('ask')).toBeLessThan(doing.indexOf('check'));
    const last = told.at(-1) as Progress;
    expect(last).toMatchObject({ asked: 2, tries: 4, language: 'en' });
    expect(last.words).toBeGreaterThan(60);
    expect(last.line).toMatch(/^wax\d+ /);
    expect(last.heard).toBeGreaterThan(30);
  });

  it('asks with what there is at the end of a short video', async () => {
    const calls = api({});
    expect(await findBySound(film(14), asr, options())).not.toBeNull();
    expect(calls.asked).toBe(1);
  });

  it('hears an opening without words while the model is on its way', async () => {
    api({});
    let ready = () => {};
    const slow = {
      ...asr,
      listen: async (pcm: Int16Array, t0: number) => (t0 < 60 ? [] : asr.listen(pcm, t0)),
      ready: new Promise<void>((ok) => {
        ready = ok;
      }),
    };
    const told: number[] = [];
    const onProgress = (p: Progress) => {
      told.push(p.heard);
      if (p.heard >= 60) ready();
    };
    expect(await findBySound(film(600), slow, options({ onProgress }))).not.toBeNull();
    expect(told[0]).toBeLessThan(20);
  });

  it('goes through what has no words faster, where the sound takes time to be heard', async () => {
    api({});
    const quiet = {
      ...asr,
      listen: async (pcm: Int16Array, t0: number) => (t0 < 100 ? [] : asr.listen(pcm, t0)),
    };
    const reads: number[] = [];
    const sound = film(600);
    const got = await findBySound(
      {
        ...sound,
        read: (at, size) => {
          reads.push(at);
          return sound.read(at, size);
        },
        async skip(at, to, speaks) {
          for (let t = at; t < to; t += 10)
            if ((await speaks(new Int16Array(10 * RATE), t)).length) return t;
          return to;
        },
      },
      quiet,
      options(),
    );
    expect(got).not.toBeNull();
    expect(reads[0]).toBe(100);
  });

  it('stops when told to', async () => {
    api({});
    const ac = new AbortController();
    await expect(
      findBySound(film(600), asr, options({ signal: ac.signal, onProgress: () => ac.abort() })),
    ).rejects.toThrow();
  });
});
