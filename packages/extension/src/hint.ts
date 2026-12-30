/**
 * What is playing in this frame, as a lookup hint, and how much to trust it. The popup
 * asks every frame and keeps the strongest: an embedded player's own frame often knows
 * only "video player", while the page around it names the film.
 */
import { identify, type MediaHint } from '@subtitledb/core';
import { above, cleanTitle, type Guess, readPlayer, siteNames, textOf } from './names.js';

export interface Found {
  hint: MediaHint;
  /** 3: an IMDb id or an episode the player names. 2: page metadata or a release name. 1: the tab title. 0: nothing. */
  strength: number;
  /** Other names the page has for what plays: its title or metadata may only name the site. */
  also?: string[];
}

/** What a page said of itself, and the address and the title it had when it first did. */
const first = new Map<string, { page: string; title: string }>();

/**
 * Whether what the page says of itself is of the film before: some sites go on to the next one
 * with a new address and title, and leave the rest as it was.
 */
export function outdated(doc: Document): boolean {
  const said = Array.from(
    doc.querySelectorAll('meta[property^="og:"], script[type="application/ld+json"]'),
    (n) => (n as HTMLMetaElement).content || n.textContent || '',
  ).join('\n');
  if (!said) return false;
  const { pathname = '', search = '' } = doc.location ?? {};
  const now = { page: pathname + search, title: doc.title };
  const had = first.get(said);
  if (!had) first.set(said, now);
  return Boolean(had && had.page !== now.page && had.title !== now.title);
}

/** The one film or show that an address names by its IMDb id, and the episode beside that. */
export function idIn(address: string): { id: string; season?: number; episode?: number } | null {
  let a = address;
  try {
    a = decodeURIComponent(address);
  } catch {
    // As it is, then.
  }
  const ids = [...a.matchAll(/(?<![a-z0-9])tt\d{7,8}(?!\d)/gi)];
  const id = ids[0]?.[0].toLowerCase();
  // Of several, none is the one that plays.
  if (!id || ids.some((m) => m[0].toLowerCase() !== id)) return null;
  const after = a.slice((ids[0]?.index ?? 0) + id.length);
  const at =
    /^[/_:-](\d{1,2})[/_:x-](\d{1,3})(?![\da-z])/i.exec(after) ??
    /(?<![a-z0-9])s(?:eason)?[_-]?(\d{1,2})[/_-]?e(?:p|pisode)?[_-]?(\d{1,3})(?!\d)/i.exec(a);
  const asked = (names: string) =>
    new RegExp(`[?&#](?:${names})=(\\d{1,3})(?!\\d)`, 'i').exec(a)?.[1];
  const season = at?.[1] ?? asked('s|season');
  const episode = at?.[2] ?? asked('e|ep|episode');
  return season && episode ? { id, season: Number(season), episode: Number(episode) } : { id };
}

export function pageHint(doc: Document, video: HTMLVideoElement | null, host: string): Found {
  const got = readPage(doc, video, host);
  const by = idIn(doc.location?.href ?? '');
  if (!by || got.hint.imdbId || got.hint.seriesImdbId) return got;
  const { season, episode, ...rest } = got.hint;
  const which = by.season === undefined ? { season, episode } : by;
  const hint: MediaHint =
    which.season === undefined || which.episode === undefined
      ? { ...rest, imdbId: by.id }
      : { ...rest, seriesImdbId: by.id, season: which.season, episode: which.episode };
  return { ...got, hint, strength: 3 };
}

function readPage(doc: Document, video: HTMLVideoElement | null, host: string): Found {
  const site = siteNames(doc, host);
  const src = video?.currentSrc || video?.src || '';
  // A blob: or data: address is a stream handle, not a file name.
  const named = src && !/^(blob|data|mediasource):/i.test(src) ? src : undefined;
  const raw = identify({
    doc: outdated(doc) ? null : doc,
    element: video,
    ...(named ? { src: named } : { src: '' }),
  });
  const meta = tidy(raw, site);
  if (meta.imdbId || meta.seriesImdbId || meta.tmdbId) return { hint: meta, strength: 3 };

  const player = readPlayer(video, site);
  if (player.season !== undefined && meta.season === undefined)
    return { hint: guessHint(player), strength: 3 };

  const near = [player, ...headings(doc, video).map((h) => cleanTitle(h, site))].filter(
    (g) => g.title,
  );
  const also = [...new Set(near.flatMap((g) => g.title ?? []))];
  const tab = cleanTitle(doc.title || '', site);
  // A bare file name ("sintel-excerpt.webm") says less than the tab title; a release
  // name with a year says more.
  const weakFile = raw.source === 'filename' && !raw.year;
  if (meta.title && !weakFile) return { hint: shorter(meta, near), strength: 2, also };
  if (tab.title) return { hint: shorter(guessHint(tab), near), strength: 1, also };
  const [first] = near;
  if (first) return { hint: guessHint(first), strength: 1, also };
  return meta.title ? { hint: meta, strength: 1 } : { hint: {}, strength: 0 };
}

/** A title that only says more after what is written beside the player is that. */
function shorter(h: MediaHint, near: Guess[]): MediaHint {
  const title = h.title?.toLowerCase() ?? '';
  const by = near.find((g) => {
    const name = g.title?.toLowerCase() ?? '';
    return name && (title === name || title.startsWith(`${name} `));
  });
  if (!by) return h;
  return { ...guessHint(by), ...h, title: by.title, ...(by.year ? { year: by.year } : {}) };
}

/**
 * What the page calls the video itself: what it tells the system's media keys, and the
 * heading nearest to the player.
 */
function headings(doc: Document, video: HTMLVideoElement | null): string[] {
  const names = [globalThis.navigator?.mediaSession?.metadata?.title ?? ''];
  for (let n: Element | null = video; n && n !== doc.documentElement; n = above(n)) {
    const h = Array.from(n.querySelectorAll('h1, h2, h3')).find((x) => textOf(x));
    if (!h) continue;
    names.push(textOf(h));
    break;
  }
  return names.filter((n) => n && n.length < 120);
}

function guessHint(g: Guess): MediaHint {
  const h: MediaHint = {};
  if (g.title) h.title = g.title;
  if (g.year) h.year = g.year;
  if (g.season !== undefined) h.season = g.season;
  if (g.episode !== undefined) h.episode = g.episode;
  if (g.episodeTitle) h.episodeTitle = g.episodeTitle;
  return h;
}

/** Page metadata titles carry the same names as the tab title. */
function tidy(meta: MediaHint, site: string[]): MediaHint {
  if (!meta.title || meta.source === 'filename') return meta;
  const { title: _, ...rest } = meta;
  return {
    ...rest,
    ...guessHint(cleanTitle(meta.title, site)),
    ...(meta.year ? { year: meta.year } : {}),
  };
}
