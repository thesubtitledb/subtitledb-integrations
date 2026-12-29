import type { DrillParams, SubtitleDbClient } from './client.js';
import { SubtitleDbError } from './errors.js';
import type { MediaHint } from './identify.js';
import { corpusLanguage, languageName } from './languages.js';
import type { BundleSubtitle, LookupBundle, LookupTitle } from './types.js';

/**
 * Rungs of the match ladder, strongest first. Each falls through to the next.
 *
 * tmdb is the headline key and leads the ladder; imdb sits right behind it, because
 * media servers identify content by IMDb id and not every title has a TMDB id, so
 * `explicit-tmdb` 404s for some ids and hands off to `explicit-imdb`. An episode with
 * no id of its own goes by its series' id, drilled to the season and episode
 * (`series-imdb`). Free text is the last automatic rung: the server matches the title
 * and drills to the episode, so no ranked list of titles crosses the wire.
 */
export type MatchTier = 'explicit-tmdb' | 'explicit-imdb' | 'series-imdb' | 'title' | 'manual';

export interface Candidate {
  subtitle: BundleSubtitle;
  /** Higher is better. Only comparable within one result set. */
  score: number;
  /** Human-readable justification, safe to surface in a picker. */
  reason: string;
  /**
   * A placeholder for on-device transcription rather than a corpus subtitle. It
   * carries no bytes and no `download_url`: selecting it runs the media's own audio
   * through a speech-to-text engine (see `transcribe.ts`) instead of a download.
   * Offered only when `transcribe` is configured and a transcriber is wired, and
   * never chosen by `autoSelect`, which only ever picks a real corpus candidate.
   */
  synthetic?: true;
}

/** Plain characters in place of the ones that make markup. */
const PLAIN: Record<string, string> = { '<': '(', '>': ')', '&': '+', '"': "'" };

/**
 * Text from the API for a player to show. Several players write a label into their page
 * as HTML, and anyone can name an upload, so what could be read as markup is replaced
 * here, for every adapter.
 */
export function plainText(s: string): string {
  return s.replace(/[<>&"]/g, (c) => PLAIN[c] as string);
}

/**
 * The language code of a track, 'und' when what the API sent is no code. Players build
 * ids and attributes from it.
 */
export function trackLanguage(c: Candidate): string {
  const { language } = c.subtitle;
  return /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(language) ? language : 'und';
}

/**
 * What a viewer reads in the captions menu. Safe for a player that draws it as HTML.
 *
 * One function, because three adapters had three versions of it and a menu is the
 * only place a viewer meets this integration at all. The hard part is that most of
 * the corpus carries no release name: thirty English candidates for one film then
 * produced thirty entries reading "English", and picking one was a lottery. The cue
 * count is the only other field that differs between them, so it is what tells them
 * apart when there is no name to use.
 */
export function candidateLabel(c: Candidate): string {
  const s = c.subtitle;
  // A synthetic row is not a corpus file and must never read like one: it is the
  // media's own audio transcribed on the device, so it is labelled as such and marked
  // with the language it will produce rather than a cue count it does not have yet.
  if (c.synthetic) {
    return s.language === 'und'
      ? 'AI subtitles'
      : plainText(`AI subtitles (${languageName(s.language)})`);
  }
  const bits: string[] = [languageName(s.language)];
  if (s.hearing_impaired) bits.push('HI');
  // Stored names carry stray whitespace; trimmed on both sides of the cut.
  const release = s.release_name?.trim();
  if (release) bits.push(release.slice(0, 40).trim());
  else if (s.cues > 0) bits.push(`${s.cues} lines`);
  return plainText(bits.join(' - '));
}

export interface MatchResult {
  /** The title we resolved to, when we resolved one. */
  title: LookupTitle | null;
  /** Ranked, already filtered to formats the player can render. */
  candidates: Candidate[];
  /** Which rung produced the result. `manual` means nothing automatic worked. */
  tier: MatchTier;
  /** Subtitles dropped purely because the player cannot render their format. */
  unrenderable: number;
  /**
   * Subtitles dropped because they are filed under a different episode. Counted
   * rather than shown: the wrong episode's lines are worse than no lines.
   */
  wrongEpisode: number;
  /** Subtitles dropped as partial: under a quarter of the usual lines for their language. */
  partial: number;
}

/** Everything ranking needs. No client, because ranking issues no requests. */
export interface RankOptions {
  hint: MediaHint;
  /** Preference order. Earlier is better. Empty means no language preference. */
  languages?: string[] | undefined;
  /**
   * Formats this session can put in front of a viewer: what the player parses
   * natively, plus anything the client side converter can reach. A hard filter, not
   * a preference, because handing a player a format it cannot parse produces a
   * silent empty caption track. Omitted, every format is kept.
   */
  formats?: string[] | undefined;
  /** Prefer, or avoid, hearing-impaired subtitles. Undefined means no preference. */
  hearingImpaired?: boolean | undefined;
  /**
   * The most subtitles per language. `rank` keeps this many in all; `findSubtitles`
   * reads and keeps this many for each language, 100 to a request. Default 100.
   */
  limit?: number | undefined;
}

export interface MatchOptions extends RankOptions {
  client: SubtitleDbClient;
  signal?: AbortSignal | undefined;
}

const DEFAULT_LIMIT = 100;
/** The most rows the API returns for one request. More takes an offset. */
export const PAGE = 100;
/** How much each step down the language preference list costs. */
const LANGUAGE_STEP = 20;
/** How close two release names have to be before we call it the same encode. */
const EXACT_RELEASE = 0.95;

function normalise(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      // Strip combining marks so "Amelie" and "Amelie" with an accent compare equal.
      // Uses a Unicode property escape so this source file stays pure ASCII.
      .replace(/\p{M}/gu, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
  );
}

/** Dice coefficient over bigrams. Cheap, and forgiving of word order and punctuation. */
export function similarity(a: string, b: string): number {
  const x = normalise(a);
  const y = normalise(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const grams = (s: string) => {
    const out = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      out.set(g, (out.get(g) ?? 0) + 1);
    }
    return out;
  };
  const ga = grams(x);
  const gb = grams(y);
  let overlap = 0;
  let total = 0;
  for (const n of ga.values()) total += n;
  for (const [g, n] of gb) {
    total += n;
    const have = ga.get(g);
    if (have) overlap += Math.min(have, n);
  }
  return total === 0 ? 0 : (2 * overlap) / total;
}

/** A year, or an episode marker: S01, S01E02, S01E02E03, E02, 1x02. */
function isMarker(w: string): boolean {
  return /^(19|20)\d\d$/.test(w) || /^(s\d+(e\d+)*|e\d+|\d+x\d+)$/.test(w);
}

/** Says nothing about the encode: a marker, a bare number or a library id tag. */
function isNoise(w: string): boolean {
  return isMarker(w) || /^(\d+|tt\d+|(imdb|tmdb|tvdb)(id)?)$/.test(w);
}

/**
 * Whether a file name says anything about the encode beyond title, year and episode:
 * a source, a resolution, a group. "The Matrix (1999)" does not, so a subtitle named
 * "The.Matrix.1999" agrees with it on the title alone, which is not a release match.
 * The title's and episode title's words are skipped, then everything up to the first
 * year or episode marker, which is still the title when the host gave none.
 */
export function carriesRelease(
  release: string | undefined,
  title?: string | undefined,
  episodeTitle?: string | undefined,
): boolean {
  const skip = new Set(`${normalise(title ?? '')} ${normalise(episodeTitle ?? '')}`.split(' '));
  let words = normalise(release ?? '')
    .split(' ')
    .filter((w) => w && !skip.has(w));
  const cut = words.findIndex(isMarker);
  if (cut >= 0) words = words.slice(cut + 1);
  return words.some((w) => !isNoise(w));
}

function scoreSubtitle(s: BundleSubtitle, opts: RankOptions): { score: number; reason: string } {
  const reasons: string[] = [];
  let score = 0;

  const langs = opts.languages ?? [];
  if (langs.length) {
    const idx = langs.indexOf(s.language);
    if (idx >= 0) {
      score += 100 - idx * LANGUAGE_STEP;
      reasons.push(`preferred language ${s.language}`);
    } else {
      score -= 50;
    }
  }

  if (opts.hearingImpaired !== undefined) {
    if (s.hearing_impaired === opts.hearingImpaired) {
      score += 15;
      reasons.push(opts.hearingImpaired ? 'hearing impaired' : 'not hearing impaired');
    } else {
      score -= 15;
    }
  }

  // Release-name agreement is the strongest signal a subtitle matches this exact
  // encode, when the file's name says which encode it is.
  const release = s.release_name?.trim();
  const { hint } = opts;
  if (release && hint.release && carriesRelease(hint.release, hint.title, hint.episodeTitle)) {
    const sim = similarity(release, hint.release);
    if (sim >= EXACT_RELEASE) {
      score += 60;
      reasons.push('same release');
    } else if (sim > 0.5) {
      score += sim * 30;
      reasons.push('release name is close');
    }
  }

  // An episode we could confirm, rather than one we merely could not rule out.
  if (opts.hint.season !== undefined && s.season != null && !wrongEpisode(s, opts.hint)) {
    score += 20;
    reasons.push(`season ${opts.hint.season} episode ${opts.hint.episode}`);
  }

  // A subtitle with no cues cannot render.
  if (s.cues === 0) {
    score -= 500;
    reasons.push('no cues');
  }

  return { score, reason: reasons.join(', ') || `${s.language} ${s.format}` };
}

/**
 * Whether this subtitle is filed under a different episode. A row with no season is
 * kept: unknown is not wrong.
 */
function wrongEpisode(s: BundleSubtitle, hint: MediaHint): boolean {
  if (hint.season === undefined || hint.episode === undefined) return false;
  // Lookup items omit both: the drilled address already names the episode.
  if (s.season == null || s.episode == null) return false;
  return s.season !== hint.season || s.episode !== hint.episode;
}

/** A row with under a quarter of its language's median line count is partial. */
const PARTIAL = 4;

/** The median line count per language, over languages with three rows or more. */
function typicalCues(subs: BundleSubtitle[]): Map<string, number> {
  const by = new Map<string, number[]>();
  for (const s of subs) {
    if (!(s.cues > 0)) continue;
    const cues = by.get(s.language);
    if (cues) cues.push(s.cues);
    else by.set(s.language, [s.cues]);
  }
  const typical = new Map<string, number>();
  for (const [language, cues] of by) {
    if (cues.length < 3) continue;
    cues.sort((a, b) => a - b);
    typical.set(language, cues[Math.floor(cues.length / 2)] as number);
  }
  return typical;
}

/**
 * Filter, score and order. Ties break on the id, so two runs of the same query agree
 * on the order.
 */
export function rank(
  subs: BundleSubtitle[],
  opts: RankOptions,
): { candidates: Candidate[]; dropped: number; wrong: number; partial: number } {
  const renderable = opts.formats ? new Set(opts.formats.map((f) => f.toLowerCase())) : null;
  const playable = renderable ? subs.filter((s) => renderable.has(s.format.toLowerCase())) : subs;
  const dropped = subs.length - playable.length;

  // The wrong episode is not a worse match, it is the wrong file: showing it is how
  // a viewer ends up watching episode 14 with episode 15's lines. So it is a filter,
  // the same as a format the player cannot parse.
  const ofEpisode = playable.filter((s) => !wrongEpisode(s, opts.hint));
  const wrong = playable.length - ofEpisode.length;

  // A file with a fraction of the usual lines covers only the foreign dialogue, and a
  // release name like the video's would otherwise rank it first.
  const typical = typicalCues(ofEpisode);
  const usable = ofEpisode.filter(
    (s) => !(s.cues > 0 && s.cues * PARTIAL < (typical.get(s.language) ?? 0)),
  );
  const partial = ofEpisode.length - usable.length;

  const candidates = usable
    .map((subtitle) => {
      const { score, reason } = scoreSubtitle(subtitle, opts);
      return { subtitle, score, reason };
    })
    .sort((a, b) => b.score - a.score || a.subtitle.id - b.subtitle.id)
    .slice(0, opts.limit ?? DEFAULT_LIMIT);

  return { candidates, dropped, wrong, partial };
}

/**
 * 404 is "this rung does not apply", not a failure worth aborting on. A 400 is not: the
 * request itself was refused, and the next rung would send the same parameters, so it
 * propagates with the API's own code and message.
 */
function isFallthrough(err: unknown): boolean {
  return err instanceof SubtitleDbError && err.status === 404;
}

/**
 * The scoped subtitle page inside a bundle: the files that belong to exactly what was
 * asked for. The API puts them in the top-level `subtitles` page at every scope, so a
 * drilled episode, a drilled season, a movie and a whole series all read the same way.
 */
function scopedItems(b: LookupBundle): BundleSubtitle[] {
  return b.subtitles.items;
}

/**
 * Fetch a bundle, up to `cap` rows per preferred language, and merge them in the
 * caller's order.
 *
 * One request per language rather than one comma list, so that each language gets its
 * own `limit` rows and its own page walk: a single list shares one page between every
 * language in it, and the default `sort=lang` then fills it with the alphabetically
 * earliest codes. The requests go out at once, and each is independently cacheable at
 * the edge. Within one language, the API sends at most 100 rows a request, so a
 * longer list is read a page at a time until the title runs out, the cap is reached,
 * or a page brings nothing new.
 */
export async function fetchBundlePage(
  fetchOne: (lang: string | undefined, offset: number, limit: number) => Promise<LookupBundle>,
  langs: string[] | undefined,
  cap: number = PAGE,
): Promise<{ title: LookupTitle; subs: BundleSubtitle[] }> {
  const readLanguage = async (lang: string | undefined) => {
    const pages: LookupBundle[] = [];
    const seen = new Set<number>();
    let read = 0;
    let more = true;
    while (more) {
      const b = await fetchOne(lang, read, Math.min(PAGE, cap - read));
      const items = scopedItems(b);
      const fresh = items.filter((s) => !seen.has(s.id));
      for (const s of fresh) seen.add(s.id);
      pages.push(b);
      read += items.length;
      // No new row means the offset was ignored or went past the end.
      more = fresh.length > 0 && read < cap && read < (b.subtitles.total ?? 0);
    }
    return pages;
  };

  const pages = (await Promise.all((langs?.length ? langs : [undefined]).map(readLanguage))).flat();

  // Preserve the caller's language priority, and drop any duplicate id defensively.
  const seen = new Set<number>();
  const subs: BundleSubtitle[] = [];
  for (const b of pages) {
    for (const s of scopedItems(b)) {
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      subs.push(s);
    }
  }

  // Every language reads at least one page.
  return { title: (pages[0] as LookupBundle).title, subs };
}

/**
 * Walk the ladder and return ranked candidates.
 *
 * Only ever issues lookup-shaped requests. Subtitle bytes are never fetched here,
 * which is what keeps eager loading affordable: one cacheable JSON request per player
 * (per language), regardless of how many subtitles come back.
 */
export async function findSubtitles(input: MatchOptions): Promise<MatchResult> {
  const codes = [...new Set((input.languages ?? []).map(corpusLanguage).filter(Boolean))];
  const opts = { ...input, languages: codes };
  const { client, hint, signal } = opts;
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const langs = codes.length ? codes : undefined;

  // The limit holds per language, so the ranked list keeps that many for each.
  const keep = { ...opts, limit: limit * (langs?.length ?? 1) };
  const finish = (
    title: LookupTitle | null,
    subs: BundleSubtitle[],
    tier: MatchTier,
  ): MatchResult => {
    const { candidates, dropped, wrong, partial } = rank(subs, keep);
    return { title, candidates, tier, unrenderable: dropped, wrongEpisode: wrong, partial };
  };

  // The drill shared by every verb on every rung. A series narrows to exactly
  // `season`/`episode`; a movie asked for a season answers 400 (by-tmdb with type
  // `movie` leaves them off).
  const drill: DrillParams = {
    ...(hint.season !== undefined ? { season: hint.season } : {}),
    ...(hint.episode !== undefined ? { episode: hint.episode } : {}),
    ...(signal ? { signal } : {}),
  };

  const via = async (
    verb: (p: DrillParams) => Promise<LookupBundle>,
    tier: MatchTier,
  ): Promise<MatchResult | null> => {
    try {
      // The first page goes without an offset, so its URL, and its cache entry, are
      // the ones a single page always had.
      const { title, subs } = await fetchBundlePage(
        (lang, offset, pageLimit) =>
          verb({
            ...drill,
            limit: pageLimit,
            ...(offset ? { offset } : {}),
            ...(lang ? { lang } : {}),
          }),
        langs,
        limit,
      );
      return finish(title, subs, tier);
    } catch (err) {
      if (isFallthrough(err)) return null;
      throw err;
    }
  };

  // Rung 1: an explicit TMDB id. Not every title has one, so this 404s for some ids
  // and falls through to imdb. TMDB numbers films and shows apart, so the typed path
  // is used: the hint's own type, else `tv` for an episode.
  if (hint.tmdbId !== undefined) {
    const episodic = hint.season !== undefined || hint.episode !== undefined;
    const type = hint.tmdbType ?? (episodic ? 'tv' : undefined);
    const r = await via(
      (p) => client.byTmdb(hint.tmdbId as number, { ...p, ...(type ? { type } : {}) }),
      'explicit-tmdb',
    );
    if (r) return r;
  }

  // Rung 2: an explicit IMDb id. Works for films and, importantly, for TV episodes:
  // the corpus stores each episode under its own episode-level IMDb id. This is the
  // rung media servers hit, since they hand over an IMDb id.
  if (hint.imdbId) {
    const r = await via((p) => client.byImdb(hint.imdbId as string, p), 'explicit-imdb');
    if (r) return r;
  }

  // Rung 3: the series' IMDb id, drilled to the season and episode. A page's structured
  // data often names the series and not the episode. A name can resolve to another
  // show (the API answers "Friends" with Matlock), and an id cannot.
  if (hint.seriesImdbId && hint.seriesImdbId !== hint.imdbId) {
    const r = await via((p) => client.byImdb(hint.seriesImdbId as string, p), 'series-imdb');
    if (r) return r;
  }

  // Rung 4: free text, drilled to the episode when the numbers are known. The server
  // matches the title (top-1) and narrows by season/episode, so no title list crosses
  // the wire.
  if (hint.title && hint.title.length > 1) {
    const r = await via((p) => client.byTitle(hint.title as string, p), 'title');
    if (r) return r;
  }

  return finish(null, [], 'manual');
}
