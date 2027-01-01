/**
 * The titles the viewer is asked about when the sound alone does not name the film: what the page
 * calls it, where there is a title of that name, and the two or three the words fit alike.
 */
import type { CueTitle } from '@subtitledb/core';
import { t } from './i18n.js';
import { cleanTitle, nameOnly, shorterTitles } from './names.js';
import type { Suggestion } from './titles.js';

/** So many are listed. With more the words say too little. */
const MOST = 3;
/** Names of the page that are looked up. */
const NAMES = 5;
/** A page and the catalogue may differ by so many years. */
const YEARS = 2;
/** With so many times fewer files it is a namesake that is hardly meant. */
const RARE = 20;

/** The name of a film, and of many a page that has a player in it. */
const ANY =
  /^(home|video|videos|player|videoplayer|watch|live|movie|film|stream|untitled|index|embed)$/;

/** What a page says plays. */
export interface PageName {
  title: string;
  year?: number;
  season?: number;
  episode?: number;
}

const plain = (s: string) =>
  s
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');

/** The year written in a title, in brackets. */
export function yearIn(title: string): number | undefined {
  const said = /[([]\s*((?:19|20)\d{2})\s*[)\]]/.exec(title)?.[1];
  return said ? Number(said) : undefined;
}

/** The forms of a page's names to look up, best first. */
export function toLookUp(names: readonly PageName[]): PageName[] {
  const out: PageName[] = [];
  for (const n of names) {
    const year = yearIn(n.title) ?? n.year;
    const whole = n.title.replace(/_+/g, ' ');
    const short = nameOnly(whole);
    // No title has brackets with something about it.
    const first = /\S\s*[([]/.test(whole) ? [short, whole] : [whole, short];
    const add = (title: string, year?: number) => {
      const key = plain(title);
      if (key.length < 2 || (ANY.test(key) && !year)) return;
      if (out.some((o) => plain(o.title) === key)) return;
      out.push({ ...n, title, ...(year ? { year } : {}) });
    };
    for (const title of first) add(title, year);
    // A year at the end, without brackets, may be a part of the title.
    const bare = cleanTitle(whole);
    if (bare.title && bare.year) add(bare.title, bare.year);
    for (const title of shorterTitles(whole)) add(title, year);
  }
  return out.slice(0, NAMES);
}

/** Those of the titles found that have this very name. */
export function namesakes(name: PageName, found: readonly Suggestion[]): Suggestion[] {
  const key = plain(name.title);
  const inShow = name.season !== undefined && name.episode !== undefined;
  const same = found.filter(
    (s) => !s.series && s.files > 0 && plain(s.name) === key && (s.tv || !inShow),
  );
  const off = (s: Suggestion) => Math.abs((s.year ?? 0) - (name.year ?? 0));
  const most = Math.max(...same.map((s) => s.files));
  const kept =
    name.year && !inShow
      ? same
          .filter((s) => off(s) <= YEARS)
          .sort((a, b) => off(a) - off(b))
          .slice(0, 1)
      : same.filter((s) => s.files * RARE >= most).slice(0, inShow ? 1 : MOST);
  const { season = null, episode = null } = name;
  return inShow
    ? kept.map((s) => ({ ...s, series: { imdb: s.imdb, name: s.name }, season, episode }))
    : kept;
}

/** A title the API named, as the search lists it. */
export const asSuggestion = (c: CueTitle): Suggestion => ({
  imdb: c.imdb,
  name: c.name,
  year: c.year,
  tv: c.media_type === 'tv',
  poster: null,
  files: 1,
  series: c.episode ? { imdb: c.imdb, name: c.name } : null,
  season: c.season ?? null,
  episode: c.episode ?? null,
});

const idOf = (s: Suggestion) => s.series?.imdb ?? s.imdb;

/** One is asked about, several are listed. What the words and the page both say is the one. */
export function toAskAbout(
  page: readonly Suggestion[],
  close: readonly Suggestion[],
): Suggestion[] {
  const both = close.find((c) => page.some((p) => idOf(p) === idOf(c)));
  if (both) return [both];
  return [...page, ...(close.length > MOST ? [] : close)].slice(0, MOST);
}

/** As the viewer is asked about it. */
export function fullName(s: Suggestion): string {
  if (s.series) return `${s.series.name} · ${t('hero.episode', s.season ?? 0, s.episode ?? 0)}`;
  return s.year && !s.tv ? `${s.name} (${s.year})` : s.name;
}
