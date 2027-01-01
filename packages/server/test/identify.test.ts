import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Truth } from '../../subbot/test/fake-workers.js';
import { identify } from '../src/identify.js';
import { dir, engine, makeFilm } from './films.js';

const NUMBERS = 'one two three four five six seven eight nine ten eleven twelve'.split(' ');
/** Five words every two seconds, and none of them twice in the same order. */
const lines = (duration: number, first = 0): Truth[] =>
  Array.from({ length: Math.floor(duration / 2) }, (_, i) => {
    const n = i + first;
    const word = (k: number) => NUMBERS[Math.floor(n / 12 ** k) % 12];
    return { t0: 2 * i + 0.5, t1: 2 * i + 2, text: `${word(0)} ${word(1)} and ${word(0)} again` };
  });

const vtt = (cues: Truth[]) => {
  const at = (s: number) => new Date(s * 1000).toISOString().slice(11, 23);
  return `WEBVTT\n\n${cues.map((c) => `${at(c.t0)} --> ${at(c.t1)}\n${c.text}\n`).join('\n')}`;
};
const CODE = 'Sb2tJ9gDgJOLr9tRibafRQ';
/** As the API answers: the episode's own id, and not the series'. */
const match = {
  download_url: `https://api.thesubtitledb.org/get/${CODE}`,
  imdb_id: 'tt1232244',
  season: 2,
  episode: 3,
  lang: 'en',
  shift_ms: 0,
  hits: 30,
};

/** SubtitleDB: what each question is answered with in turn, and what the file says. */
function subtitleDb(answers: unknown[], file: string) {
  const questions: Array<{ lang: string; cues: unknown[] }> = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v1/subbot/identify') {
      questions.push(JSON.parse(String(init?.body)));
      return Response.json({ match: answers.shift() ?? null, files: [], probes: 9, runner_up: 0 });
    }
    if (pathname.startsWith('/get/')) return new Response(file);
    expect(pathname).toBe(`/v1/by-subid/${CODE}`);
    const { download_url } = match;
    const subtitle = { sub_id: 7, format: 'vtt', download_url };
    const title = { imdb: 'tt0903747', tmdb_id: 1396, name: 'Breaking Bad', year: 2008 };
    return Response.json({ title, subtitle, subtitles: { items: [subtitle] } });
  });
  return questions;
}

let film: string;
beforeAll(async () => {
  film = await makeFilm('episode.mka', 300, 'eng');
});
afterEach(() => vi.unstubAllGlobals());
const options = { models: dir, workers: 2 };

describe('identify', () => {
  it('names an episode once its file goes on as the film does', async () => {
    const truth = lines(300);
    const questions = subtitleDb([null, { sub_id: 7, ...match }], vtt(truth));
    const r = await identify(film, options, engine({ truth, duration: 300 }));
    expect(r).toMatchObject({
      status: 'found',
      imdbId: 'tt0903747',
      tmdbId: 1396,
      title: 'Breaking Bad',
      year: 2008,
      season: 2,
      episode: 3,
      lang: 'en',
    });
    expect(questions).toHaveLength(2);
    expect(questions[0]?.lang).toBe('en');
    // No more of it is listened to than that takes.
    expect(r.heard).toBeLessThan(90);
  });

  it('does not take an episode that begins like it and goes on otherwise', async () => {
    const truth = lines(300);
    const other = vtt([...lines(20), ...lines(300, 700).slice(10)]);
    const questions = subtitleDb(Array(4).fill({ sub_id: 7, ...match }), other);
    const r = await identify(film, options, engine({ truth, duration: 300 }));
    expect(r).toMatchObject({ status: 'unknown', imdbId: null, title: null, lang: 'en' });
    expect(questions).toHaveLength(4);
  });

  it('gives up when nothing begins like it, and does not listen to all of it', async () => {
    const questions = subtitleDb([], '');
    const r = await identify(film, options, engine({ truth: lines(300), duration: 300 }));
    expect(r.status).toBe('unknown');
    expect(questions).toHaveLength(4);
    expect(r.heard).toBeLessThan(200);
  });

  it('does not take a lookup that failed for a film nobody knows', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 500 }));
    const r = await identify(film, options, engine({ truth: lines(300), duration: 300 }));
    expect(r.status).toBe('failed');
    expect(r.error?.message).toMatch(/500/);
  });
});
