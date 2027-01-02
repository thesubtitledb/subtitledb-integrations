/**
 * The only script of ours that is on every page, beside tap.ts. It looks for a film for as long
 * as the page is open, and sees to it that the bar is on it. The bar is in here too, asleep until
 * there is any video, and what it says is read from this device: it must be there at once, and
 * the background script may take a second to wake up. Only ai.ts comes from there, after it. This
 * notes the playlists the page fetches, reads nothing else, and sends nothing anywhere.
 */
import { VERSION } from './api.js';
import { start } from './content.js';
import { barless, findVideos, INSIDE, mainFilm, videosOf } from './film.js';
import { watchKeys } from './keys.js';
import {
  ask,
  DEFAULT_SETTINGS,
  KEY_READY,
  KEY_SETTINGS,
  type Ready,
  readSettings,
} from './shared.js';
import { watchStreams } from './streams.js';

/** Milliseconds between two looks. The events only make it sooner: none of them is sure to come. */
const EVERY = 1000;
/** The same while a page is new, or something has just been done on it. */
const OFTEN = 100;
const NEW = 20_000;
const AFTER = 5000;
/** Milliseconds between two that go through all components of a page without a video of its own. */
const DEEP = 3000;
/** The same while the page is new. */
const DEEP_OFTEN = 300;
/** What plays by itself says within this how long it is, and is a clip more often than not. */
const SOON = 1000;

declare global {
  var __tsdbSpot: boolean | undefined;
}

/** False once the extension was updated: the new one has put its own script in the page. */
const alive = () => Boolean(chrome.runtime?.id);

function spot(): void {
  watchStreams();
  watchKeys();

  let wanted = false;
  /** Until when an answer is waited for. */
  let asking = 0;
  let deep = 0;
  let often = NEW;
  /** Those in components, which are not found by their name. */
  let inside: HTMLVideoElement[] = [];
  /** When a video that does not say how long it is was first seen. */
  const seen = new WeakMap<HTMLVideoElement, number>();

  const soon = (v: HTMLVideoElement) => {
    if (v.duration || (v.paused && !v.autoplay)) return false;
    const at = seen.get(v) ?? performance.now();
    seen.set(v, at);
    return performance.now() - at < SOON;
  };

  const look = () => {
    if (!wanted || document.hidden) return;
    const own = [...document.getElementsByTagName('video')];
    if (!own.length && performance.now() >= deep) {
      deep = performance.now() + (performance.now() < often ? DEEP_OFTEN : DEEP);
      inside = findVideos(document);
    }
    const api = globalThis.__tsdb;
    const all = [...own, ...inside].filter((v) => !(api ?? { barless }).barless(v));
    if (!all.length || performance.now() < asking) return;
    if (!api?.ready()) return get(prepare);
    const v = mainFilm(all);
    if (v && !soon(v) && api.look(v) && !globalThis.__tsdbAi) get(() => ask('tsdb-film', {}));
  };

  const prepare = async () => {
    const kept = await chrome.storage.local.get(KEY_READY).then(
      (got) => got[KEY_READY] as Ready | undefined,
      () => undefined,
    );
    start().prepare(kept?.version === VERSION ? kept.setup : await ask('tsdb-near', {}));
  };

  const get = (what: () => Promise<unknown>) => {
    asking = performance.now() + AFTER;
    what().then(
      () => {
        asking = 0;
        look();
      },
      // The next look asks again.
      () => {
        asking = 0;
        often = 0;
      },
    );
  };

  const set = (raw: unknown) => {
    wanted = readSettings(raw).bar;
    look();
  };
  chrome.storage.sync
    .get(KEY_SETTINGS)
    .then((got) => set(got[KEY_SETTINGS]))
    .catch(() => set(DEFAULT_SETTINGS));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes[KEY_SETTINGS]) set(changes[KEY_SETTINGS].newValue);
  });

  // Caught on their way down, as a video's events do not come up to the document.
  for (const e of ['loadedmetadata', 'durationchange', 'playing', INSIDE])
    document.addEventListener(
      e,
      (ev) => {
        if (!alive()) return;
        for (const v of videosOf(ev))
          if (v.getRootNode() !== document && !inside.includes(v)) inside.push(v);
        look();
      },
      true,
    );
  const again = () => {
    if (!alive()) return;
    often = Math.max(often, performance.now() + AFTER);
    look();
  };
  document.addEventListener('visibilitychange', again);
  // A press may open a player.
  for (const e of ['click', 'loadstart']) document.addEventListener(e, again, true);
  const next = () => {
    if (!alive()) return;
    look();
    setTimeout(next, performance.now() < often ? OFTEN : EVERY);
  };
  next();
}

// Also put in the pages that were open when the extension came, which may just have it.
if (!globalThis.__tsdbSpot) {
  globalThis.__tsdbSpot = true;
  spot();
}
