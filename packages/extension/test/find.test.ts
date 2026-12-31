import { RATE } from '@subtitledb/subbot/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type Ears, type FindOptions, findBySound, type Progress } from '../src/find.js';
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

interface Asked {
  cues: { text: string }[];
  min_hits?: number;
}

/** The API: one file, `match` once `after` lookups came to nothing or were not sure. */
function api({ after = 0, episode = 0, text = line, before = 0, confidence = 0.95 }) {
  const calls = { asked: 0, words: [] as number[], bodies: [] as Asked[] };
  const sub = {
    id: 7,
    language: 'en',
    format: 'vtt',
    download_url: 'https://api.thesubtitledb.org/get/7',
  };
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('/by-cues')) {
      const body = JSON.parse(String(init?.body)) as Asked;
      calls.bodies.push(body);
      calls.words.push(
        body.cues
          .map((c) => c.text)
          .join(' ')
          .split(' ').length,
      );
      const sure = calls.asked++ >= after;
      if (!sure && !before) return Response.json({ title: null, subtitles: [] });
      return Response.json({
        title: { imdb: 'tt0000007', name: 'Seven', ...(episode && { season: 1, episode }) },
        confidence: sure ? confidence : before,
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

const options = (over: Partial<FindOptions> = {}): FindOptions => ({
  spoken: '',
  languages: ['en'],
  signal: new AbortController().signal,
  onProgress: () => {},
  onHeard: () => {},
  onFound: async () => {},
  onWrong: () => {},
  ...over,
});

afterEach(() => vi.unstubAllGlobals());

describe('findBySound', () => {
  it('names a film after a line or two, and hears no more of it', async () => {
    const calls = api({});
    const sound = film(600);
    const onFound = vi.fn(async () => {});
    expect(await findBySound(sound, asr, options({ onFound }))).toBe(true);
    expect(onFound).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        identified: expect.objectContaining({ imdb_id: 'tt0000007', name: 'Seven', lang: 'en' }),
      }),
      false,
    );
    expect(calls).toMatchObject({ asked: 1, words: [10], bodies: [{ min_hits: 4 }] });
    // What it had fetched ahead by then, and no more.
    expect(sound.reads).toBeLessThan(7);
  });

  it('asks again with more words while the answer is not sure, eight times at most', async () => {
    let calls = api({ after: 2, before: 0.85 });
    expect(await findBySound(film(600), asr, options())).toBe(true);
    expect(calls.asked).toBe(3);

    calls = api({ after: 99, before: 0.85 });
    const sound = film(600);
    expect(await findBySound(sound, asr, options())).toBe(false);
    expect(calls.asked).toBe(8);
    for (const [n, w] of calls.words.entries())
      if (n) expect(w).toBeGreaterThanOrEqual((calls.words[n - 1] as number) + 6);
    // It stops there, and does not hear ten minutes for nothing.
    expect(sound.reads).toBeLessThan(15);
  });

  it('takes no file that says other words at that moment, however sure the answer', async () => {
    const calls = api({ text: (n) => `other things ${n} altogether`, confidence: 1 });
    const onFound = vi.fn(async () => {});
    expect(await findBySound(film(600), asr, options({ onFound }))).toBe(false);
    expect(onFound).not.toHaveBeenCalled();
    expect(calls.asked).toBe(8);
  });

  it('puts an episode on at once, and listens on until it is sure', async () => {
    api({ episode: 3, confidence: 0.85 });
    const sound = film(600);
    const onFound = vi.fn(async () => expect(sound.reads).toBeLessThan(7));
    const onWrong = vi.fn();
    expect(await findBySound(sound, asr, options({ onFound, onWrong }))).toBe(true);
    expect(onFound).toHaveBeenCalledExactlyOnceWith(expect.anything(), true);
    expect(onWrong).not.toHaveBeenCalled();
    expect(sound.reads).toBeGreaterThan(6);
  });

  it('takes an episode off again when it goes on in other words, and does not take it twice', async () => {
    // The same opening, then other words: another episode of the show.
    api({ episode: 3, text: (n) => (n < 6 ? line(n) : 'something else is said from here on') });
    const onFound = vi.fn(async () => {});
    const onWrong = vi.fn();
    expect(await findBySound(film(600), asr, options({ onFound, onWrong }))).toBe(false);
    expect(onFound).toHaveBeenCalledOnce();
    expect(onWrong).toHaveBeenCalledOnce();
  });

  it('goes on after a lookup that failed, and says so when the last one did', async () => {
    const calls = api({});
    const good = globalThis.fetch;
    let fails = 1;
    vi.stubGlobal('fetch', async (...a: Parameters<typeof fetch>) =>
      String(a[0]).includes('/by-cues') && fails-- > 0
        ? Response.json({ error: 'bad_request', message: 'no' }, { status: 400 })
        : good(...a),
    );
    expect(await findBySound(film(600), asr, options())).toBe(true);
    expect(calls.asked).toBe(1);
    fails = 99;
    await expect(findBySound(film(600), asr, options())).rejects.toThrow();
  });

  it('tells what it is doing on the way', async () => {
    api({ after: 1 });
    const told: Progress[] = [];
    await findBySound(film(600), asr, options({ onProgress: (p: Progress) => told.push(p) }));
    const doing = told.map((p) => p.doing);
    expect(doing.indexOf('hear')).toBeLessThan(doing.indexOf('ask'));
    const last = told.at(-1) as Progress;
    expect(last).toMatchObject({ asked: 2, tries: 8, language: 'en' });
    expect(last.words).toBeGreaterThanOrEqual(20);
    expect(last.said.at(-1)?.at).toBeGreaterThan(0);
    expect(last.said.at(-1)?.text).toMatch(/^wax\d+ /);
    expect(last.heard).toBeGreaterThan(5);
  });

  it('asks with what there is at the end of a short video', async () => {
    const calls = api({});
    expect(await findBySound(film(4.5), asr, options())).toBe(true);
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
    expect(await findBySound(film(600), slow, options({ onProgress }))).toBe(true);
    expect(told[0]).toBeLessThan(20);
  });

  it('reads far ahead, side by side, until somebody speaks, and then in short parts', async () => {
    const calls = api({});
    const quiet = {
      ...asr,
      listen: async (pcm: Int16Array, t0: number) =>
        (await asr.listen(pcm, t0)).filter(([a]) => a >= 100),
    };
    const wrote: number[] = [];
    const transcribe: Ears['transcribe'] = (pcm, ...how) => {
      wrote.push(pcm.length / RATE);
      return asr.transcribe(pcm, ...how);
    };
    let going = 0;
    let most = 0;
    const sound = film(600);
    const read = async (at: number, size: number) => {
      most = Math.max(most, ++going);
      await new Promise((ok) => setTimeout(ok, 5));
      going--;
      return sound.read(at, size);
    };
    expect(await findBySound({ ...sound, read }, { ...quiet, transcribe }, options())).toBe(true);
    expect(most).toBeLessThanOrEqual(7);
    // One by one, five seconds each, it was twenty before the first words.
    expect(sound.reads).toBeLessThan(18);
    expect(wrote[0]).toBeLessThanOrEqual(5);
    expect(calls.words[0]).toBeLessThanOrEqual(20);
  });

  it('writes what sounds a little foreign once, in English, and a film in another language in that', async () => {
    api({});
    const told: string[] = [];
    const sounds =
      (odds: number): Ears['transcribe'] =>
      async (pcm, t0, t1, o) => {
        told.push(o.language);
        const r = await asr.transcribe(pcm, t0, t1, o);
        return { ...r, lang: o.language, ...(o.language === 'en' && { likely: ['de', odds] }) };
      };
    expect(await findBySound(film(600), { ...asr, transcribe: sounds(3) }, options())).toBe(true);
    expect([...new Set(told)]).toEqual(['en']);
    told.length = 0;
    await findBySound(film(600), { ...asr, transcribe: sounds(200) }, options());
    expect(told.slice(0, 2)).toEqual(['en', 'de']);
  });

  it('does not load all of an opening without words', async () => {
    api({});
    const quiet = {
      ...asr,
      listen: async (pcm: Int16Array, t0: number) =>
        (await asr.listen(pcm, t0)).filter(([a]) => a >= 243),
    };
    const sound = film(600);
    let loaded = 0;
    const read = async (at: number, size: number) => {
      if (at < 240) loaded += size;
      return sound.read(at, size);
    };
    expect(await findBySound({ ...sound, read }, quiet, options())).toBe(true);
    expect(loaded).toBeLessThan(140);
  });

  it('loads all of it where a voice is heard that is not understood', async () => {
    api({});
    const mumbled = {
      ...asr,
      transcribe: (async (pcm, t0, ...how) => {
        const r = await asr.transcribe(pcm, t0, ...how);
        return t0 < 243 ? { ...r, segments: [] } : r;
      }) as Ears['transcribe'],
    };
    const sound = film(600);
    const heard = new Set<number>();
    const read = async (at: number, size: number) => {
      for (let t = Math.floor(at); t < at + size; t++) heard.add(t);
      return sound.read(at, size);
    };
    expect(await findBySound({ ...sound, read }, mumbled, options())).toBe(true);
    expect(Array.from({ length: 240 }, (_, t) => t).filter((t) => !heard.has(t))).toEqual([]);
  });

  it('does not ask with lines the model is not sure of', async () => {
    const calls = api({});
    const music = {
      ...asr,
      transcribe: (async (pcm, t0, ...how) => {
        const r = await asr.transcribe(pcm, t0, ...how);
        const segments = r.segments.map((x) =>
          x.t0 < 60 ? { ...x, text: 'la la la la', p: 0.2 } : x,
        );
        return { ...r, segments };
      }) as Ears['transcribe'],
    };
    expect(await findBySound(film(600), music, options())).toBe(true);
    expect(calls.bodies.flatMap((b) => b.cues).filter((c) => c.text.includes('la la'))).toEqual([]);
  });

  it('reads what a player was given in short parts, as it may not have more yet', async () => {
    api({});
    const quiet = {
      ...asr,
      listen: async (p: Int16Array, t0: number) => (t0 < 60 ? [] : asr.listen(p, t0)),
    };
    const sizes: number[] = [];
    const sound = film(600);
    const read = (at: number, size: number) => {
      sizes.push(size);
      return sound.read(at, size);
    };
    const has = () => [[0, 600]] as const;
    expect(await findBySound({ ...sound, read, has }, quiet, options())).toBe(true);
    // Twelve without a word, and those with the first ones.
    expect(Math.max(...sizes.slice(0, 14))).toBe(5);
  });

  it('waits for no long part while the player loads', async () => {
    api({ after: 99 });
    const sound = film(600);
    const sizes: { at: number; size: number }[] = [];
    let to = 20;
    const read = (at: number, size: number) => {
      sizes.push({ at, size });
      // It has loaded a little more by the next read.
      to = Math.max(to, at + size + 6);
      return sound.read(at, size);
    };
    const has = () => [[0, to]] as const;
    await findBySound({ ...sound, read, has }, asr, options());
    expect(sizes.some((x) => x.at > 20)).toBe(true);
    expect(Math.max(...sizes.map((x) => x.size))).toBeCloseTo(5);
  });

  it('tells of which show it is while the episode is not known, and goes on', async () => {
    const show = { imdb: 'tt0000007', media_type: 'tv', name: 'Seven', tmdb_id: null, year: 1999 };
    const candidates = [3, 4].map((episode) => ({ ...show, season: 1, episode }));
    const calls = api({ after: 2, episode: 3 });
    const good = globalThis.fetch;
    vi.stubGlobal('fetch', async (...a: Parameters<typeof fetch>) => {
      const r = await good(...a);
      if (!String(a[0]).includes('/by-cues')) return r;
      const body = await r.json();
      return Response.json(body.title ? body : { ...body, candidates });
    });
    const onShow = vi.fn();
    const onFound = vi.fn(async () => {});
    expect(await findBySound(film(600), asr, options({ onShow, onFound }))).toBe(true);
    expect(onShow).toHaveBeenCalledTimes(2);
    expect(onShow).toHaveBeenCalledWith(show);
    expect(onFound).toHaveBeenCalledOnce();
    expect(calls.asked).toBe(3);
  });

  it('goes on writing while a lookup is out, and asks with that at once after', async () => {
    const calls = api({ after: 1 });
    const answers = fetch;
    let wrote = 0;
    const during: number[] = [];
    vi.stubGlobal('fetch', async (...a: Parameters<typeof fetch>) => {
      const before = wrote;
      await new Promise((ok) => setTimeout(ok, 20));
      during.push(wrote - before);
      return answers(...a);
    });
    const transcribe: Ears['transcribe'] = (...a) => {
      wrote++;
      return asr.transcribe(...a);
    };
    expect(await findBySound(film(600), { ...asr, transcribe }, options())).toBe(true);
    expect(during[0]).toBeGreaterThan(0);
    expect(calls.asked).toBe(2);
  });

  it('takes a less sure answer that is what the page says, and does not check that again', async () => {
    const page = { imdb: 'tt0000007', season: 1, episode: 3 };
    const once = async (over: Partial<FindOptions>) => {
      const calls = api({ episode: 3, confidence: 0.4 });
      const onFound = vi.fn(async () => {});
      const named = await findBySound(film(600), asr, options({ onFound, ...over }));
      return { named, asked: calls.asked, found: onFound.mock.calls };
    };
    expect(await once({ page })).toEqual({
      named: true,
      asked: 1,
      found: [[expect.anything(), false]],
    });
    expect(await once({ page: { ...page, episode: 4 } })).toMatchObject({ named: false, asked: 8 });
    expect(await once({})).toMatchObject({ named: false, asked: 8 });
  });

  it('leaves what is far into the film alone', async () => {
    const calls = api({});
    const sound = film(4000);
    const read = (_: number, size: number) => film(4000).read(1800, size);
    expect(await findBySound({ ...sound, read }, asr, options())).toBe(false);
    expect(calls.asked).toBe(0);
  });

  it('stops when told to', async () => {
    api({});
    const ac = new AbortController();
    await expect(
      findBySound(film(600), asr, options({ signal: ac.signal, onProgress: () => ac.abort() })),
    ).rejects.toThrow();
  });
});
