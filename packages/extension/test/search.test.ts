import type { MediaHint, QueryResult, QuerySubtitle } from '@subtitledb/core';
import { describe, expect, it } from 'vitest';
import { bestFile } from '../src/files.js';
import { useMessages } from '../src/i18n.js';
import { nameOnly } from '../src/names.js';
import { about, hintOf } from '../src/searchbox.js';
import type { Suggestion } from '../src/titles.js';

const film: Suggestion = {
  imdb: 'tt1727587',
  name: 'Sintel',
  year: 2010,
  tv: false,
  poster: null,
  files: 3,
  series: null,
  season: null,
  episode: null,
};
const show: Suggestion = { ...film, imdb: 'tt0903747', name: 'Breaking Bad', year: 2008, tv: true };
const episode: Suggestion = {
  ...film,
  imdb: 'tt0959621',
  name: 'Pilot',
  year: 2008,
  tv: true,
  series: { imdb: 'tt0903747', name: 'Breaking Bad' },
  season: 1,
  episode: 1,
};

describe('a title picked in the search on the video', () => {
  it('is looked up by its id, and a show only with an episode', () => {
    expect(hintOf(film)).toEqual({ imdbId: 'tt1727587' });
    expect(hintOf(show)).toBeNull();
    expect(hintOf(episode)).toEqual({ seriesImdbId: 'tt0903747', season: 1, episode: 1 });
    expect(hintOf({ ...episode, season: null })).toEqual({ imdbId: 'tt0959621' });
  });

  it('says what it is', () => {
    useMessages('en', { 'sugg.film': 'Film', 'sugg.series': 'Series', 'hero.episode': 'S$1 E$2' });
    expect(about(film)).toBe('2010 · Film');
    expect(about({ ...show, year: null })).toBe('Series');
    expect(about(episode)).toBe('2008 · Breaking Bad · S1 E1');
  });
});

describe('the file for it', () => {
  const hint: MediaHint = { imdbId: 'tt1727587' };
  const file = (id: number, duration_s: number, text: string | Error) =>
    ({
      id,
      label: `file ${id}`,
      release: '',
      language: 'en',
      subtitle: { duration_s },
      load: async () => {
        if (text instanceof Error) throw text;
        return { text };
      },
    }) as unknown as QuerySubtitle;
  const vtt = 'WEBVTT\n\n00:01.000 --> 00:02.000\nHello\n';
  const among =
    (...results: QuerySubtitle[]) =>
    async () =>
      ({ results, hint }) as QueryResult;
  const video = { duration: 900 };

  it('is the one as long as the video', async () => {
    const got = await bestFile(hint, 'en', video, among(file(1, 4000, vtt), file(2, 880, vtt)));
    expect(got).toMatchObject({ id: 2, label: 'file 2', hint, cues: [{ start: 1000 }] });
  });

  it('is the next one when that cannot be loaded or is empty', async () => {
    const got = await bestFile(
      hint,
      'en',
      video,
      among(file(1, 890, new Error('gone')), file(2, 880, 'WEBVTT\n'), file(3, 2000, vtt)),
    );
    expect(got?.id).toBe(3);
  });

  it('is none in a language without any, or for a title that is not there', async () => {
    expect(await bestFile(hint, 'en', video, among())).toBeNull();
    // Nobody picked the title: a file for the whole film is not for a trailer of it.
    const clip = { duration: 150 };
    const files = among(file(2, 880, vtt));
    expect(await bestFile(hint, 'en', clip, files, 0, true)).toBeNull();
    expect(await bestFile(hint, 'en', clip, files)).not.toBeNull();
    expect(await bestFile(hint, 'en', video, files, 0, true)).not.toBeNull();
    const lost = async () => {
      throw Object.assign(new Error('no'), { code: 'not_found' });
    };
    expect(await bestFile(hint, 'en', video, lost)).toBeNull();
  });

  it('is an error when none of them could be loaded, or there is no connection', async () => {
    await expect(bestFile(hint, 'en', video, among(file(1, 1, new Error('down'))))).rejects.toThrow(
      'down',
    );
    const down = async () => {
      throw new Error('offline');
    };
    await expect(bestFile(hint, 'en', video, down)).rejects.toThrow('offline');
  });
});

it('begins a search with the name alone', () => {
  expect(nameOnly('The Red House (1947) | Classic Film Noir Thriller')).toBe('The Red House');
  expect(nameOnly('Get Lamp (2010) (documentary about interactive fiction)')).toBe('Get Lamp');
  expect(nameOnly('Sintel - Open Movie')).toBe('Sintel');
  expect(nameOnly('Spider-Man')).toBe('Spider-Man');
  expect(nameOnly('[REC]')).toBe('[REC]');
});
