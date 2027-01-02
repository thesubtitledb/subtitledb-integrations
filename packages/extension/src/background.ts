/**
 * Puts the bar on a film that spot.ts saw: what the popup does when it is opened. It also does
 * the lookups of the search on the video, as a page may forbid them to a script that is in it,
 * and sees to it that a speech model is downloaded once.
 */
import { localeLanguages } from '@subtitledb/core';
import { MODEL_BYTES, MODELS, modelUrl } from '@subtitledb/subbot';
import { TARGET, tagRequests, VERSION } from './api.js';
import { takeCarried } from './carry.js';
import { bestFile, listFiles } from './files.js';
import { loadMessages, locale, messages, pickLocale } from './i18n.js';
import { modelsFor, targetFrom } from './mt-files.js';
import {
  type Asks,
  DEFAULT_STYLE,
  KEY_DARKER,
  KEY_LANG,
  KEY_READY,
  KEY_SETTINGS,
  KEY_STYLE,
  KEY_TO,
  MODEL_CACHE,
  NOW,
  type Ready,
  readSettings,
  type Setup,
  type Style,
} from './shared.js';
import { counts, posterUrl, seasons, suggest } from './titles.js';

type From = { tab?: { id?: number; title?: string; url?: string }; frameId?: number };
type Does = { [K in keyof Asks]: (m: Asks[K]['ask'], from: From) => Promise<Asks[K]['got']> };

const does: Does = {
  'tsdb-near': makeReady,
  'tsdb-film': async (_, from) => put(place(from), 'ai.js'),
  'tsdb-model': ({ model }) => keepModel(model),
  async 'tsdb-has-model'({ model }) {
    return Boolean(await (await caches.open(MODEL_CACHE)).match(modelUrl(model)));
  },
  'tsdb-translator': ({ from, to }) => keepTranslator(from, to),
  'tsdb-awake': async () => true,
  'tsdb-titles': ({ q }) => suggest(q),
  async 'tsdb-tab'(_, { tab }) {
    const { title = '', url = '' } = tab ?? {};
    return { title, host: URL.canParse(url) ? new URL(url).hostname : '' };
  },
  'tsdb-seasons': ({ imdb }) => seasons(imdb),
  'tsdb-poster': async ({ path }) => picture(path),
  'tsdb-counts': ({ q }) => counts(q),
  'tsdb-files': ({ hint, language, video }) => listFiles(hint, language, video),
  'tsdb-subtitle': ({ hint, language, video, skip, sure, id }) =>
    bestFile(hint, language, video, undefined, skip, sure, id),
};

chrome.runtime.onMessage.addListener((m, from, answer: (got: { ok: unknown } | null) => void) => {
  const type = (m as { type?: unknown } | null)?.type;
  // The worker frame has its own, which it answers itself.
  if (typeof type !== 'string' || !Object.hasOwn(does, type)) return false;
  void tagRequests();
  (does[type as keyof Asks] as (m: unknown, from: unknown) => Promise<unknown>)(m, from).then(
    (ok) => answer({ ok }),
    (err) => {
      console.warn(`SubtitleDB: ${type}`, err);
      answer(null);
    },
  );
  return true;
});

if (TARGET === 'firefox') takeCarried();

/**
 * The pages that are open already get what the others have from their start: Chrome does not do
 * that by itself, neither for a new extension nor for an update. Without it nothing works on
 * them until they are loaded again.
 */
async function openPages(fresh: boolean): Promise<void> {
  const put = (tabId: number, file: string, world: 'ISOLATED' | 'MAIN') =>
    chrome.scripting
      .executeScript({ ...NOW, target: { tabId, allFrames: true }, files: [file], world })
      // One of the browser's own pages.
      .catch(() => {});
  for (const { id, discarded, url } of await chrome.tabs.query({})) {
    if (id === undefined || discarded || !/^https?:/.test(url ?? '')) continue;
    // The one of the last version is part of the page, and goes on.
    if (fresh) await put(id, 'tap.js', 'MAIN');
    await put(id, 'spot.js', 'ISOLATED');
  }
}
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install' || reason === 'update') void openPages(reason === 'install');
});

// The browser's language may be another after a start.
for (const on of [chrome.runtime.onInstalled, chrome.runtime.onStartup])
  on.addListener(() => void makeReady());
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  if (changes[KEY_LANG] || changes[KEY_SETTINGS]) void makeReady();
  if (changes[KEY_LANG] || changes[KEY_TO]) nextTranslator();
});

/** What had the background of before, and was saved for another reason, gets the new one, once. */
async function darker(): Promise<void> {
  if ((await chrome.storage.local.get(KEY_DARKER))[KEY_DARKER]) return;
  const saved = (await chrome.storage.sync.get(KEY_STYLE))[KEY_STYLE] as Partial<Style> | undefined;
  if (saved?.box === 0.55)
    await chrome.storage.sync.set({ [KEY_STYLE]: { ...saved, box: DEFAULT_STYLE.box } });
  await chrome.storage.local.set({ [KEY_DARKER]: true });
}
chrome.runtime.onInstalled.addListener(() => void darker());

// The model that both start with is here before it is first wanted. A browser that was not
// online then has it after its next start.
for (const on of [chrome.runtime.onInstalled, chrome.runtime.onStartup])
  on.addListener(() => {
    keepModel(MODELS.fast.live)
      .catch((err) => console.info('SubtitleDB: no model yet', err))
      .finally(nextTranslator);
  });

/** So is what translates English, which most films are in, into the language that is offered. */
function nextTranslator(): void {
  chrome.storage.sync
    .get([KEY_LANG, KEY_TO])
    .then((got) =>
      keepTranslator('en', targetFrom('en', [got[KEY_LANG], got[KEY_TO], ...localeLanguages()])),
    )
    .catch((err) => console.info('SubtitleDB: no translator yet', err));
}

const keepTranslator = (from: string, to: string): Promise<boolean> =>
  awake(async () => Boolean(await modelsFor(from, to)));

/** This script is put to sleep after half a minute in which it calls nothing. */
async function awake<T>(work: () => Promise<T>): Promise<T> {
  const calls = setInterval(() => void chrome.storage.sync.get(KEY_LANG), 20_000);
  try {
    return await work();
  } finally {
    clearInterval(calls);
  }
}

type Place = { tabId: number; frameIds: number[] };

const place = ({ tab, frameId }: From): Place => {
  if (tab?.id === undefined) throw new Error('not from a page');
  return { tabId: tab.id, frameIds: [frameId ?? 0] };
};

async function put(target: Place, file: string): Promise<boolean> {
  await chrome.scripting.executeScript({ ...NOW, target, files: [file] });
  return true;
}

/** What the bar needs to know is kept where a page can read it without waiting for this script. */
async function makeReady(): Promise<Omit<Setup, 'vid'>> {
  const saved = await chrome.storage.sync.get([KEY_LANG, KEY_SETTINGS]);
  const { ui, quality, spoken } = readSettings(saved[KEY_SETTINGS]);
  await loadMessages(ui || pickLocale(chrome.i18n.getUILanguage()));
  const lang = saved[KEY_LANG];
  const setup = {
    locale: locale(),
    words: messages(),
    languages: [typeof lang === 'string' ? lang : (localeLanguages()[0] ?? 'en')],
    quality,
    spoken,
  };
  await chrome.storage.local.set({ [KEY_READY]: { version: VERSION, setup } satisfies Ready });
  return setup;
}

async function picture(path: string): Promise<string> {
  const url = posterUrl(path);
  const r = url ? await fetch(url) : null;
  if (!r?.ok) throw new Error(`the poster answered ${r?.status}`);
  let all = '';
  for (const b of new Uint8Array(await r.arrayBuffer())) all += String.fromCharCode(b);
  return btoa(all);
}

const coming = new Map<string, Promise<boolean>>();

/**
 * The worker that listens keeps the model once it has it all, some seconds after it began. A page
 * that is left or a run that ends before that would mean the whole download again.
 */
function keepModel(model: string): Promise<boolean> {
  let on = coming.get(model);
  if (!on) {
    on = download(model).finally(() => coming.delete(model));
    coming.set(model, on);
  }
  return on;
}

async function download(model: string): Promise<boolean> {
  const size = Object.hasOwn(MODEL_BYTES, model) && MODEL_BYTES[model];
  if (!size) return false;
  const url = modelUrl(model);
  const cache = await caches.open(MODEL_CACHE);
  if (await cache.match(url)) return true;
  return awake(async () => {
    const r = await fetch(url);
    const bytes = r.ok ? await r.arrayBuffer() : null;
    // The sizes listed are rounded: this is for a page of text sent in its place.
    if (!bytes || bytes.byteLength < size * 0.9) throw new Error(`the model answered ${r.status}`);
    const headers = { 'content-type': 'application/octet-stream' };
    await cache.put(url, new Response(bytes, { headers }));
    return true;
  });
}
