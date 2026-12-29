import { describe, expect, it } from 'vitest';
import { orEnglish } from '../src/window.js';

describe('orEnglish', () => {
  const window = (lang: string, odds: number) => ({
    lang,
    english: async () => ({
      lang: 'en',
      ...(lang === 'en' ? {} : { likely: [lang, odds] as [string, number] }),
    }),
  });
  it('takes a language for what it is once it was clearly heard, and rare ones for English', async () => {
    const sure = new Set<string>();
    const ask = async (lang: string, odds: number) => {
      const { english, ...r } = window(lang, odds);
      return (await orEnglish(r as Awaited<ReturnType<typeof english>>, sure, english)).lang;
    };
    expect(await ask('de', 3)).toBe('en');
    expect(await ask('de', 200)).toBe('de');
    expect(await ask('de', 3)).toBe('de');
    expect(await ask('fr', 3)).toBe('en');
    expect(await ask('cy', 90)).toBe('en');
  });
});
