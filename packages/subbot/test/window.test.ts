import { describe, expect, it } from 'vitest';
import { RATE } from '../src/audio/resample.js';
import type { Segment } from '../src/cues.js';
import type { Span } from '../src/schedule.js';
import { after, englishFirst, orEnglish, whole } from '../src/window.js';

describe('orEnglish', () => {
  const window = (lang: string, odds: number) => ({
    lang,
    segments: ['a line'],
    english: async () => ({
      lang: 'en',
      segments: ['a line'],
      ...(lang === 'en' ? {} : { likely: [lang, odds] as [string, number] }),
    }),
  });
  it('takes a language for what it is once it was clearly heard, and rare ones for English', async () => {
    const sure = new Set<string>();
    const sureToo = new Set<string>();
    const ask = async (lang: string, odds: number, speech = 4) => {
      const { english, ...r } = window(lang, odds);
      const as = await orEnglish(r as Awaited<ReturnType<typeof english>>, speech, sure, english);
      // Written in English first it comes to the same.
      const other = async (l: string) => ({ lang: l, segments: ['a line'] });
      const first = await englishFirst(await english(), speech, sureToo, other);
      expect(first.lang).toBe(as.lang);
      return as.lang;
    };
    expect(await ask('de', 3)).toBe('en');
    expect(await ask('de', 200)).toBe('de');
    expect(await ask('de', 3)).toBe('de');
    expect(await ask('fr', 3)).toBe('en');
    expect(await ask('cy', 90)).toBe('en');
    // A word of English tells little. A sentence does.
    expect(await ask('en', 0, 1)).toBe('en');
    expect(await ask('es', 130)).toBe('es');
    expect(await ask('en', 0)).toBe('en');
    expect(await ask('tr', 130)).toBe('en');
    expect(await ask('de', 30)).toBe('de');
    expect(await ask('de', 3)).toBe('en');
    expect(await ask('ja', 900)).toBe('ja');
  });
});

describe('a sentence that goes on', () => {
  const tokens = ['It', ' is', ' not', ' ov', 'er', ' ye'].map((text, i) => ({
    text,
    t0: 10 + i / 2,
    t1: 10.5 + i / 2,
    p: 0.9,
  }));
  const said = [{ t0: 10, t1: 13, text: 'It is not over ye', nsp: 0, p: 0.9, tokens }];
  const heard = { pcm: new Int16Array(3 * RATE), at: 10, spans: [[10, 13]] as Span[] };

  it('is written without the word that is being said', () => {
    expect(whole(said, heard, 13)).toMatchObject([{ text: 'It is not over', t1: 12.5 }]);
    expect(whole(said, { ...heard, spans: [[10, 12.6]] }, 13)).toEqual(said);
    const one = [{ ...said[0], text: 'It', tokens: undefined }] as unknown as Segment[];
    expect(whole(one, heard, 13)).toEqual(one);
  });

  it('gives what was said after a pause in it', () => {
    expect(after(said, 11.5)).toMatchObject([{ text: ' over ye', t0: 11.5 }]);
    expect(after(said, 13)).toEqual([]);
    expect(after(said, 9)).toEqual(said);
  });
});
