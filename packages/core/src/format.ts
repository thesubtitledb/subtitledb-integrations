import { CONVERTIBLE } from './convert.js';
import { SubtitleDbError } from './errors.js';

/**
 * Refuses a format that is neither srt, vtt, ass or ssa nor one the page listed itself: what
 * such a file holds is not known.
 */
export function checkFormat(format: string, listed: readonly string[] = []): void {
  const f = format.toLowerCase();
  if (CONVERTIBLE.has(f) || listed.some((l) => l.toLowerCase() === f)) return;
  throw new SubtitleDbError({
    message: `the subtitle is in the format "${format}", not srt, vtt, ass or ssa`,
    code: 'download_failed',
  });
}
