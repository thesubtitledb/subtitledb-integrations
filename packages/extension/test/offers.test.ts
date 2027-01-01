import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { useMessages } from '../src/i18n.js';
import { asSuggestion, fullName, namesakes, toAskAbout, toLookUp } from '../src/offers.js';
import type { AiStatus } from '../src/shared.js';
import { labelFor, offersAi } from '../src/steps.js';
import type { Suggestion } from '../src/titles.js';

beforeAll(() =>
  useMessages(
    'en',
    JSON.parse(readFileSync(new URL('../static/locales/en.json', import.meta.url), 'utf8')),
  ),
);

const film = (imdb: string, name: string, year: number | null, files = 100): Suggestion => ({
  imdb,
  name,
  year,
  tv: false,
  poster: null,
  files,
  series: null,
  season: null,
  episode: null,
});
const show = (imdb: string, name: string): Suggestion => ({ ...film(imdb, name, 1999), tv: true });

describe('what a page calls it', () => {
  it('is looked up without what it says beside the name', () => {
    const names = toLookUp([{ title: 'Plan 9 From Outer Space (1958) (awful sci-fi)' }]);
    expect(names[0]).toEqual({ title: 'Plan 9 From Outer Space', year: 1958 });
    expect(toLookUp([{ title: 'tears_of_steel_1080p' }]).map((n) => n.title)).toContain(
      'tears of steel',
    );
  });

  it('has the year that is written in it, whatever else the page says', () => {
    const [first] = toLookUp([
      { title: 'Night of the Living Dead (1968) - The Flesh', year: 2026 },
    ]);
    expect(first).toEqual({ title: 'Night of the Living Dead', year: 1968 });
  });

  it('may have its year without brackets, or a number that is a part of it', () => {
    expect(toLookUp([{ title: 'Night_of_the_Living_Dead_1968' }])).toEqual([
      { title: 'Night of the Living Dead 1968' },
      { title: 'Night of the Living Dead', year: 1968 },
    ]);
    expect(toLookUp([{ title: 'Wonder Woman 1984' }])[0]).toEqual({ title: 'Wonder Woman 1984' });
  });

  it('is not looked up where it only names a player', () => {
    expect(toLookUp([{ title: 'Video player' }, { title: 'Home' }, { title: 'Live' }])).toEqual([]);
    expect(toLookUp([{ title: 'Home', year: 2015 }])).toEqual([{ title: 'Home', year: 2015 }]);
  });

  it('is the title of that very name and nearest year', () => {
    const found = [
      film('tt1', 'Detour', 2016),
      film('tt2', 'Détour', 1945),
      film('tt3', 'Detours', 1945),
    ];
    const of = (year?: number) =>
      namesakes({ title: 'DETOUR', ...(year ? { year } : {}) }, found).map((s) => s.imdb);
    expect(of(1946)).toEqual(['tt2']);
    expect(of(1990)).toEqual([]);
    expect(of()).toEqual(['tt1', 'tt2']);
  });

  it('is nothing without files, and no namesake hardly anybody has', () => {
    const found = [
      film('tt1', 'Charade', 1963, 400),
      film('tt2', 'Charade', 1984, 3),
      film('tt3', 'Charade', 1953, 0),
    ];
    expect(namesakes({ title: 'Charade' }, found).map((s) => s.imdb)).toEqual(['tt1']);
  });

  it('is an episode where the page has its numbers', () => {
    const found = [film('tt1', 'A Show', 2001), show('tt2', 'A Show')];
    const [got, ...more] = namesakes({ title: 'A Show', season: 2, episode: 5 }, found);
    expect(more).toEqual([]);
    expect(got).toMatchObject({ series: { imdb: 'tt2' }, season: 2, episode: 5 });
    expect(got && fullName(got)).toBe('A Show · S2 E5');
  });
});

describe('which titles are asked about', () => {
  const a = film('tt1', 'One', 1940);
  const b = film('tt2', 'Two', 1950);
  const c = film('tt3', 'Three', 1960);
  const d = film('tt4', 'Four', 1970);

  it('the one that the words and the page agree on', () => {
    expect(toAskAbout([b], [a, b, c, d])).toEqual([b]);
  });

  it('else all of them, unless the words fit too many', () => {
    expect(toAskAbout([], [a, b])).toEqual([a, b]);
    expect(toAskAbout([c], [a, b])).toEqual([c, a, b]);
    expect(toAskAbout([], [a, b, c, d])).toEqual([]);
  });

  it('an episode the API names keeps its numbers', () => {
    const s = asSuggestion({
      imdb: 'tt9',
      tmdb_id: null,
      media_type: 'tv',
      name: 'A Show',
      year: 1999,
      season: 1,
      episode: 3,
    });
    expect(fullName(s)).toBe('A Show · S1 E3');
  });

  it('is what the label says, in place of the offer of AI transcription', () => {
    const none = { told: '', fresh: false, lines: false, first: null };
    const s = (offers?: Suggestion[]): AiStatus => ({
      phase: 'unknown',
      find: true,
      ...(offers ? { offers } : {}),
    });
    expect(labelFor(s([a]), none)).toEqual({
      text: 'Lookup subtitles for One (1940)?',
      busy: false,
      asks: true,
    });
    expect(labelFor(s([a, b]), none).text).toBe('Which one is it?');
    expect(offersAi(s([a]))).toBe(false);
    expect(offersAi(s())).toBe(true);
  });
});
