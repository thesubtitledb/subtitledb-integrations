import { describe, expect, it } from 'vitest';
import { englishFirst, orEnglish } from '../src/window.js';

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
