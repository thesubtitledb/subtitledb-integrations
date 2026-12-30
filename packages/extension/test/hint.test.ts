import { describe, expect, it } from 'vitest';
import { idIn } from '../src/hint.js';

describe('the title that an address names', () => {
  it.each([
    ['https://a.example/movie/tt0133093', { id: 'tt0133093' }],
    ['https://a.example/movie/tt0133093?quality=1080&s=', { id: 'tt0133093' }],
    ['https://a.example/film/tt0133093-the-matrix-1999', { id: 'tt0133093' }],
    ['https://a.example/tv/tt4574334/1/2', { id: 'tt4574334', season: 1, episode: 2 }],
    ['https://a.example/tv/tt4574334-1-12/', { id: 'tt4574334', season: 1, episode: 12 }],
    ['https://a.example/#/watch/tt4574334%3A2%3A3', { id: 'tt4574334', season: 2, episode: 3 }],
    [
      'https://a.example/e?imdb=tt4574334&season=2&episode=10',
      { id: 'tt4574334', season: 2, episode: 10 },
    ],
    ['https://a.example/tt4574334/s01e04', { id: 'tt4574334', season: 1, episode: 4 }],
    [
      'https://a.example/show/tt4574334/season-3/episode-5',
      { id: 'tt4574334', season: 3, episode: 5 },
    ],
  ])('%s', (address, want) => expect(idIn(address)).toEqual(want));

  it('is none where there are two, or what only looks like one', () => {
    expect(idIn('https://a.example/tt0133093?next=tt4574334')).toBeNull();
    expect(idIn('https://a.example/watt0133093')).toBeNull();
    expect(idIn('https://a.example/tt013309312')).toBeNull();
    expect(idIn('https://a.example/watch?v=abc%')).toBeNull();
  });
});
