/**
 * The only script that is on every page. It waits for a film to play and then has the
 * background script put the bar on it. It reads nothing else, and sends nothing anywhere.
 */
import { isFilm } from './film.js';
import { KEY_SETTINGS, readSettings } from './shared.js';

let wanted = false;
let done = false;

function look(v: EventTarget | null): void {
  if (!wanted || done || !(v instanceof HTMLVideoElement) || !isFilm(v)) return;
  done = true;
  try {
    chrome.runtime.sendMessage({ type: 'tsdb-film' }).catch(() => {});
  } catch {
    // The extension was updated since: this page has the old script until it is loaded again.
  }
}

const set = (raw: unknown) => {
  wanted = readSettings(raw).bar;
};
chrome.storage.sync
  .get(KEY_SETTINGS)
  .then((got) => set(got[KEY_SETTINGS]))
  .catch(() => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'sync' && changes[KEY_SETTINGS]) set(changes[KEY_SETTINGS].newValue);
});
// Caught on their way down, as a video's events do not come up to the document. The second
// one is for a player that grows after it starts.
for (const e of ['playing', 'timeupdate'])
  document.addEventListener(e, (ev) => look(ev.target), true);
