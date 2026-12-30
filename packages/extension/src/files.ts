/** The files of a title, and what is in one. For the popup and for the search on the video. */
import {
  type Cue,
  type MediaHint,
  parseVtt,
  type QueryResult,
  type QuerySubtitle,
  query,
} from '@subtitledb/core';
import { apiFetch, CLIENT } from './api.js';
import { sortCues } from './cues.js';
import { byFit, type FitVideo, fit } from './fit.js';
import type { LoadRequest } from './shared.js';

export function filesIn(hint: MediaHint, language: string): Promise<QueryResult> {
  return query({
    hint,
    lang: language,
    limit: 100,
    clientName: CLIENT,
    downloadClient: CLIENT,
    fetch: apiFetch,
    removeWatermark: true,
    convertTo: 'vtt',
    cues: true,
  });
}

export async function cuesOf(r: QuerySubtitle): Promise<Cue[]> {
  const got = await r.load();
  return sortCues(got.cues ?? parseVtt(got.text));
}

/** Files tried before it is said that none could be loaded. */
const TRIES = 3;

/**
 * The file that fits the video best, or null when there is none in this language. `sure`: only
 * one that is as long as the video, for a title that nobody picked.
 */
export async function bestFile(
  hint: MediaHint,
  language: string,
  video: FitVideo,
  files = filesIn,
  skip = 0,
  sure = false,
): Promise<(Omit<LoadRequest, 'vid'> & { name?: string }) | null> {
  let got: QueryResult;
  try {
    got = await files(hint, language);
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'not_found') return null;
    throw err;
  }
  const fits = (r: QuerySubtitle) =>
    fit({ durationS: r.subtitle.duration_s, release: r.release }, video);
  let rows = byFit(got.results, fits);
  // A page about a film may play its trailer, and one about a show any episode.
  if (sure) {
    if (got.title?.media_type === 'tv' && !hint.episode) return null;
    rows = rows.filter((r) => fits(r)?.why === 'same');
  }
  let failed: unknown;
  for (const r of rows.slice(skip, skip + TRIES)) {
    try {
      const cues = await cuesOf(r);
      if (!cues.length) throw new Error('no lines in it');
      const name = got.title?.name;
      const label = r.release || r.label;
      const found = { cues, label, language: r.language, id: r.id, hint: got.hint };
      return name ? { ...found, name } : found;
    } catch (err) {
      failed = err;
    }
  }
  if (failed) throw failed;
  return null;
}
