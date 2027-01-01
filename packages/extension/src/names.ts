/**
 * What is playing, read from the words on a page. The same for every site: none is named here.
 * A page's title mostly carries the site's own name, which its address gives away, and a player
 * calls the elements with the title a title.
 */

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Words that stand beside a site's name in a title, and mean nothing without it. */
const BESIDE = /^(the|at|home|video|videos|official|site|app|watch|online|co|com|org|net)$/;

/** Whether `text` is only a name of the site: "Some Films" on somefilms.example. */
export function isSite(text: string, site: string[]): boolean {
  const words = text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const own = words.filter((w) => !BESIDE.test(w.toLowerCase()));
  const names = site.map(plain);
  // A word of the address has to begin with it: "It" is a film, also on bits.example.
  return (
    (own.length ? own : words).length > 0 &&
    names.some((name) => {
      let at = 0;
      const all = plain(own.join(''));
      if (all.length > 2 && name.startsWith(all)) return true;
      for (const w of words.map(plain)) if (name.startsWith(w, at)) at += w.length;
      return (
        at > 2 && at >= plain(own.join('')).length && own.every((w) => name.includes(plain(w)))
      );
    })
  );
}

/** What a site may call itself: the words of its address, and what its page says. */
export function siteNames(doc: Document | null, host: string): string[] {
  const labels = host.toLowerCase().split('.').slice(0, -1);
  const said = ['meta[property="og:site_name"]', 'meta[name="application-name"]'].map(
    (q) => doc?.querySelector(q)?.getAttribute('content') ?? '',
  );
  // "getsomething.com" and "watchsomething.com" call themselves something.
  const short = labels.map((l) => l.replace(/^(get|watch|my|the|go|play)(?=.{3})/, ''));
  const whole = plain(host.replace(/^www\./i, ''));
  return [...new Set([whole, ...labels, ...short, ...said])].filter(
    (s) => s.length > 1 && s !== 'www',
  );
}

export interface Episode {
  season?: number;
  episode?: number;
  episodeTitle?: string;
}

// S1:E3, S01E03, S1 E3, S1.E3, S1 - E3, S1 · E3, "Season 1 Episode 3", "Season 1, Ep. 3", 1x03.
const EPISODE: RegExp[] = [
  /\bS(?:eason)?\s*(\d{1,3})\s*[:.,\s·•|–—-]*\s*E(?:p(?:isode)?\.?)?\s*(\d{1,4})\b/i,
  /\bSeason\s+(\d{1,3})\s*[,:-]?\s*(?:Episode|Ep\.?)\s*(\d{1,4})\b/i,
  /\b(\d{1,2})x(\d{2,3})\b/,
];

/** Season and episode from text a player shows, plus the episode name after them. */
export function parseEpisode(text: string): Episode {
  const t = text.replace(/\s+/g, ' ').trim();
  for (const re of EPISODE) {
    const m = re.exec(t);
    if (!m) continue;
    const out: Episode = { season: Number(m[1]), episode: Number(m[2]) };
    const rest = t
      .slice((m.index ?? 0) + m[0].length)
      .replace(/^[\s:.,·•|"'“—–-]+|["'”]+$/g, '')
      .trim();
    if (rest) out.episodeTitle = rest;
    return out;
  }
  return {};
}

export interface Guess extends Episode {
  title?: string;
  year?: number;
}

/**
 * A page or player title read as a film or episode: the site's name off either end, a year in
 * brackets or at the end taken as the year, and an episode marker split off with
 * everything after it as the episode name.
 */
export function cleanTitle(raw: string, site: string[] = []): Guess {
  let t = raw.replace(/\s+/g, ' ').trim();
  if (isSite(t, site)) return {};
  const first = /^([^:|–—-]+)\s*[:|–—-]\s+(?=\S)/.exec(t);
  const last = /\s+(?:[|•·–—-]|on|from)\s+([^|•·–—-]+)$/i.exec(t);
  if (last?.[1] && isSite(last[1], site)) t = t.slice(0, last.index);
  else if (first?.[1] && isSite(first[1], site)) t = t.slice(first[0].length);
  // Generic noise many sites add.
  t = t
    .replace(/^\(\d+\)\s*/, '')
    .replace(/^(watch|stream)\s+/i, '')
    .replace(/\s+(online|full movie|free)(\s+(free|online|hd))*$/i, '')
    .replace(/\s*[|•·]\s*[^|•·]*$/, (m) => (/\d/.test(m) ? m : ''))
    .trim();
  const out: Guess = {};
  const ep = parseEpisode(t);
  for (const re of EPISODE) {
    const m = re.exec(t);
    if (m) {
      Object.assign(out, ep);
      t = t.slice(0, m.index).replace(/[\s:,—–-]+$/, '');
      break;
    }
  }
  const y = /\s*[([]\s*((?:19|20)\d{2})\s*[)\]]\s*$|\s+((?:19|20)\d{2})$/.exec(t);
  // A bare number at the end is a year only if it could be one: Blade Runner 2049 is not.
  if (y && y.index > 0 && Number(y[1] ?? y[2]) <= new Date().getFullYear() + 1) {
    out.year = Number(y[1] ?? y[2]);
    t = t.slice(0, y.index);
  }
  t = t.replace(/[\s:,—–-]+$/, '').trim();
  if (t) out.title = t;
  return out;
}

/** A page's name for a video without what it says about it: a search for all of it finds nothing. */
export function nameOnly(title: string): string {
  const [name = ''] = title.split(/\s*[|([]|\s[-–—]\s/);
  return name.trim().length > 1 ? name.trim() : title;
}

// Words a video's own title adds after the film's: "Sintel movie 4K", "Dune Official Trailer".
const NOISE =
  /\s+(?:(?:full|open|official|short|feature|animated|hd)\s+)?(?:movie|film|trailer|teaser|clip|4k|uhd|hd|2160p|1080p|720p)\b.*$/i;

/**
 * Shorter forms of a title that matched nothing, best first: the part before a spaced
 * separator ("Sintel - Open Movie by Blender Foundation", "Sintel : Blender Foundation
 * : Internet Archive"), then without trailing noise words. A colon with no space
 * before it stays, so "Mission: Impossible" is not cut.
 */
export function shorterTitles(title: string): string[] {
  const t = title.replace(/\s+/g, ' ').trim();
  const out: string[] = [];
  const add = (s: string) => {
    const v = s.replace(/[\s:,—–-]+$/, '').trim();
    if (v.length > 1 && v !== t && !out.includes(v)) out.push(v);
  };
  const head = t.split(/\s+[-–—|•·:]\s+/)[0] ?? t;
  add(head);
  add(head.replace(NOISE, ''));
  add(t.replace(NOISE, ''));
  return out;
}

/**
 * An element's text with its pieces kept apart: players put the show, "S1:E3" and the
 * episode name in sibling spans, and textContent runs them together.
 */
export function textOf(el: Node): string {
  const parts: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === 3) parts.push(n.nodeValue ?? '');
    else for (const c of Array.from(n.childNodes)) walk(c);
  };
  walk(el);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** What a player calls the elements that say what plays. */
const TITLED = ['class', 'id', 'data-testid', 'data-uia', 'data-automation-id']
  .flatMap((a) => [`[${a}*="title" i]`, `[${a}*="episode" i]`])
  .join(',');

/**
 * What the player beside this video shows as its title. An episode counts only when it is the
 * one episode named there: a list of them says nothing about which is on.
 */
export function readPlayer(video: Element | null, site: string[]): Guess {
  for (let n: Element | null = video; n; n = above(n)) {
    const texts = Array.from(n.querySelectorAll(TITLED))
      .slice(0, 80)
      .map(textOf)
      .filter((s) => s && s.length < 200);
    if (!texts.length) continue;
    const parts = texts.map((s) => cleanTitle(s, site));
    const title = parts.find((p) => p.title)?.title;
    if (!title) continue;
    const marked = texts.map(parseEpisode).filter((e) => e.season !== undefined);
    const which = new Set(marked.map((e) => `${e.season}x${e.episode}`));
    if (which.size === 1) return { title, ...marked.find((e) => e.episodeTitle), ...marked[0] };
    // Among many titles none is the one that plays.
    const all = new Set(parts.flatMap((p) => p.title ?? []));
    if (all.size <= 2) return parts.find((p) => p.title) ?? {};
    return {};
  }
  return {};
}

export const above = (n: Element): Element | null =>
  n.parentElement ?? (n.getRootNode() as ShadowRoot).host ?? null;
