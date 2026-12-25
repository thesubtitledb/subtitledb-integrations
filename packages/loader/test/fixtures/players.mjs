/** Stands in for the bindings chunk. See engine.mjs. */
import { handle } from './engine.mjs';

export const calls = [];

export function attachSubtitleDb(target, options) {
  calls.push({ target, options });
  return handle('videojs');
}

/** The one element every player here plays in, by the shape sync.test.ts gives it. */
export function mediaOf() {
  return { tagName: 'VIDEO', className: '', addEventListener() {}, parentElement: null };
}
