/**
 * The only script of ours that is on every page, beside tap.ts. It waits until there is a film
 * and then has the background script put the bar on it. It reads nothing else, and sends
 * nothing anywhere.
 */
import { isFilm } from './film.js';
import { KEY_SETTINGS, readSettings } from './shared.js';

/** Milliseconds before it asks again, when the film was gone by the time the bar came. */
const AGAIN = 1000;

let wanted = false;
let done = false;

function look(v: EventTarget | null): void {
  if (!wanted || done || !(v instanceof HTMLVideoElement) || !isFilm(v)) return;
  done = true;
  const again = () =>
    setTimeout(() => {
      done = false;
      if (v.isConnected) look(v);
    }, AGAIN);
  try {
    chrome.runtime
      .sendMessage({ type: 'tsdb-film' })
      .then((on) => on || again())
      .catch(again);
  } catch {
    // The extension was updated since: this page has the old script until it is loaded again.
  }
}

const lookAll = () => document.querySelectorAll('video').forEach(look);

const set = (raw: unknown) => {
  wanted = readSettings(raw).bar;
  // What was there before it was known whether the bar is wanted.
  lookAll();
};
chrome.storage.sync
  .get(KEY_SETTINGS)
  .then((got) => set(got[KEY_SETTINGS]))
  .catch(() => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes[KEY_SETTINGS]) set(changes[KEY_SETTINGS].newValue);
});
// Caught on their way down, as a video's events do not come up to the document. The later
// ones are for a player that grows after its film is there.
for (const e of ['loadedmetadata', 'durationchange', 'playing', 'timeupdate'])
  document.addEventListener(e, (ev) => look(ev.target), true);
addEventListener('resize', lookAll);
document.addEventListener(
  'pointerover',
  (e) => e.target instanceof HTMLVideoElement && look(e.target),
  {
    capture: true,
    passive: true,
  },
);
