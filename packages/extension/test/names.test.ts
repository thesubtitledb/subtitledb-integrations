import { describe, expect, it } from 'vitest';
import { cleanTitle, isSite, parseEpisode, shorterTitles } from '../src/names.js';

describe('isSite', () => {
  it.each([
    ['Netflix', 'netflix', true],
    ['Prime Video', 'primevideo', true],
    ['Disney+', 'disneyplus', true],
    ['video Dailymotion', 'dailymotion', true],
    ['Fandango at Home', 'fandango', true],
    ['Max', 'max', true],
    ['Mad Max', 'max', false],
    ['It', 'bits', false],
    ['Up', 'upstream', false],
    ['The Matrix', 'netflix', false],
  ])('%s on %s: %s', (text, label, want) => {
    expect(isSite(text, [label])).toBe(want);
  });
});

describe('parseEpisode', () => {
  it.each([
    ['S1:E3 The Vanishing', { season: 1, episode: 3, episodeTitle: 'The Vanishing' }],
    ['S01E03', { season: 1, episode: 3 }],
    ['S2 E10: Pilot', { season: 2, episode: 10, episodeTitle: 'Pilot' }],
    ['Season 1, Ep. 3 Name', { season: 1, episode: 3, episodeTitle: 'Name' }],
    ['Season 4 Episode 12', { season: 4, episode: 12 }],
    ['Stranger Things S1:E3 Holly, Jolly', { season: 1, episode: 3, episodeTitle: 'Holly, Jolly' }],
    ['3x07 "Title"', { season: 3, episode: 7, episodeTitle: 'Title' }],
  ])('%s', (text, want) => {
    expect(parseEpisode(text)).toEqual(want);
  });

  it('finds nothing in a film title', () => {
    expect(parseEpisode('Se7en')).toEqual({});
    expect(parseEpisode('2001: A Space Odyssey')).toEqual({});
  });
});

describe('cleanTitle', () => {
  it('takes the site off the tab title', () => {
    expect(cleanTitle('The Matrix (1999) - YouTube', ['youtube'])).toEqual({
      title: 'The Matrix',
      year: 1999,
    });
    expect(cleanTitle('Big Buck Bunny on Vimeo', ['vimeo'])).toEqual({
      title: 'Big Buck Bunny',
    });
    expect(cleanTitle('Watch Perfect Days | MUBI', ['mubi'])).toEqual({
      title: 'Perfect Days',
    });
    expect(cleanTitle('Some clip - video Dailymotion', ['dailymotion'])).toEqual({
      title: 'Some clip',
    });
  });

  it('splits an episode marker off a show title', () => {
    expect(cleanTitle('Friends S03E05 The One with Frank Jr.')).toEqual({
      title: 'Friends',
      season: 3,
      episode: 5,
      episodeTitle: 'The One with Frank Jr.',
    });
  });

  it('reads a trailing year and leaves numbers in the middle alone', () => {
    expect(cleanTitle('Heat 1995')).toEqual({ title: 'Heat', year: 1995 });
    expect(cleanTitle('Blade Runner 2049')).toEqual({ title: 'Blade Runner 2049' });
    expect(cleanTitle('2001: A Space Odyssey')).toEqual({ title: '2001: A Space Odyssey' });
  });
});

describe('shorterTitles', () => {
  it('tries the part before a separator, then without noise words', () => {
    // Real titles that matched nothing whole: YouTube, Internet Archive, Wikimedia Commons.
    expect(shorterTitles('Sintel - Open Movie by Blender Foundation')[0]).toBe('Sintel');
    expect(
      shorterTitles('Sintel : Blender Foundation : Free Download, Borrow, and Streaming')[0],
    ).toBe('Sintel');
    expect(shorterTitles('Sintel movie 4K')).toEqual(['Sintel']);
    expect(shorterTitles('Dune: Part Two Official Trailer 2')).toEqual(['Dune: Part Two']);
  });

  it('keeps a colon that is part of the name, and offers nothing it cannot shorten', () => {
    expect(shorterTitles('Mission: Impossible - Dead Reckoning')).toEqual(['Mission: Impossible']);
    expect(shorterTitles('Heat')).toEqual([]);
  });
});
