/**
 * The toolbar popup. It finds the videos in the tab, guesses what is playing, asks the
 * API through the same core client every other integration uses, and hands the chosen
 * file's cues to the frame that holds the video. Every lookup and download is named
 * `<browser>-extension`.
 *
 * Nothing persists here but settings: what is on screen lives in the tab's content
 * script, so closing the popup changes nothing and reopening it reads it back.
 */
import {
  type Cue,
  corpusLanguage,
  type LookupTitle,
  localeLanguages,
  type MediaHint,
  parseVtt,
  type QueryResult,
  type QuerySubtitle,
  type SubtitleDbError,
  toVtt,
} from '@subtitledb/core';
import { tagRequests } from './api.js';
import { formatOffset, sortCues } from './cues.js';
import { cuesOf, filesIn } from './files.js';
import { byFit, type Fit, fit, GOOD, versionOf } from './fit.js';
import { glide } from './glide.js';
import {
  bcp47,
  LOCALES,
  languageLabel,
  loadMessages,
  locale,
  localize,
  messages,
  num,
  pickLocale,
  t,
} from './i18n.js';
import { logo } from './logo.js';
import { sameLanguage } from './mt-files.js';
import { shorterTitles } from './names.js';
import { edgeShadow, FAMILY, syncName } from './overlay.js';
import { CLOSE } from './pair.js';
import { type Near, ProgressView, progressOf, RUN_CSS, RunView } from './progress.js';
import {
  type AiStart,
  type AiStatus,
  BOX_COLORS,
  COLOR_NAMES,
  COMMON,
  DEFAULT_DUAL,
  DEFAULT_STYLE,
  type Dual,
  type FindStart,
  type FoundTitle,
  type FrameScan,
  inSync,
  KEY_DUAL,
  KEY_LANG,
  KEY_SETTINGS,
  KEY_STYLE,
  type Loaded,
  type LoadRequest,
  NOW,
  PRESETS,
  type Preset,
  presetOf,
  readDual,
  readSettings,
  readStyle,
  type SecondRequest,
  type Settings,
  type Setup,
  type Style,
  secondColor,
  TEXT_COLORS,
  type Translation,
  within,
} from './shared.js';
import { asksAbout, clock, labelFor, mb, offersAi, question } from './steps.js';
import { posterUrl, type Season, type Suggestion, seasons, suggest } from './titles.js';

const SITE = 'https://thesubtitledb.org';
const ALL = ['<all_urls>'];
const PAGE = 30;
/** Files tried for the second subtitle before the best timed of them is kept. */
const TRIES = 3;

type Frame = FrameScan & { frameId: number; ai: AiStatus | null; near: Near | null };
interface Target {
  frameId: number;
  vid: number;
}
/** A title picked from the suggestions: its ids stand while the box still shows its name. */
interface Chosen {
  name: string;
  imdbId?: string;
  seriesImdbId?: string;
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { cls?: string } = {},
  ...kids: (Node | string)[]
) => {
  const n = document.createElement(tag);
  const { cls, ...rest } = props;
  if (cls) n.className = cls;
  Object.assign(n, rest);
  n.append(...kids);
  return n;
};
const input = (id: string) => $<HTMLInputElement>(id);

let tabId = 0;
let frames: Frame[] = [];
let target: Target | null = null;
let loaded: Loaded | null = null;
let detected: MediaHint = {};
/** What else the page calls the video, for when `detected` finds nothing. */
let also: string[] = [];
let chosen: Chosen | null = null;
let result: QueryResult | null = null;
let shown = PAGE;
let searchRun = 0;
let lang = 'en';
let dual: Dual = DEFAULT_DUAL;
/** Which subtitle the list of files is for. */
let slot: 'first' | 'second' = 'first';
let secondRun = 0;
let style: Style = DEFAULT_STYLE;
let settings: Settings = readSettings(null);
let aiTimer: ReturnType<typeof setInterval> | undefined;
let tree: { imdb: string; seasons: Season[] } | null = null;
const posters = new Map<string, string | null>();

// ------------------------------------------------------------------ talking to the tab

async function run<A extends unknown[], T>(
  frameIds: number[] | 'all',
  func: (...args: A) => T,
  args: A,
): Promise<{ frameId: number; result?: Awaited<T> }[]> {
  return chrome.scripting.executeScript({
    ...NOW,
    target: frameIds === 'all' ? { tabId, allFrames: true } : { tabId, frameIds },
    func,
    args,
  });
}

/** Seconds that all frames of a page have to answer. */
const FRAMES_S = 3;

async function scan(): Promise<void> {
  const look = (frames: number[] | 'all') =>
    run(frames, () => {
      const tsdb = globalThis.__tsdb;
      return tsdb ? { scan: tsdb.scan(), ai: tsdb.status(), near: tsdb.near() } : null;
    }, []);
  const got = await within(look('all'), FRAMES_S).catch(() => look([0]));
  frames = got
    .filter((g) => g.result)
    .map((g) => ({
      ...(g.result?.scan as FrameScan),
      ai: g.result?.ai ?? null,
      near: g.result?.near ?? null,
      frameId: g.frameId,
    }));
}

function allVideos() {
  return frames.flatMap((f) => f.videos.map((v) => ({ ...v, frameId: f.frameId, top: f.top })));
}

// ------------------------------------------------------------------ start

async function main(): Promise<void> {
  void tagRequests();
  const saved = await chrome.storage.sync
    .get([KEY_LANG, KEY_STYLE, KEY_SETTINGS, KEY_DUAL])
    .catch(() => ({}) as Record<string, unknown>);
  settings = readSettings(saved[KEY_SETTINGS]);
  applyTheme();
  await loadMessages(settings.ui || pickLocale(chrome.i18n.getUILanguage()));
  localize();
  glide(document.body, '.sugg li, .res, .match, .now-t, #trAsk', 'b, .rn, .tr-t');
  lang =
    typeof saved[KEY_LANG] === 'string'
      ? (saved[KEY_LANG] as string)
      : (localeLanguages()[0] ?? 'en');
  style = readStyle(saved[KEY_STYLE]);
  dual = readDual(saved[KEY_DUAL]);
  wireStatic();

  const tab = await targetTab();
  if (!tab?.id || !/^(https?|file):/i.test(tab.url ?? 'https:')) {
    return notice(t('notice.notHere.title'));
  }
  tabId = tab.id;
  if (!(await chrome.permissions.contains({ origins: ALL }))) {
    return notice(t('notice.allow.title'), '', t('notice.allow.button'), async () => {
      if (await chrome.permissions.request({ origins: ALL })) location.reload();
    });
  }
  try {
    const put = (target: { tabId: number; allFrames?: boolean }) =>
      chrome.scripting.executeScript({ ...NOW, target, files: ['content.js'] });
    // One frame that hangs would keep the others waiting: then it is the page itself alone.
    await within(put({ tabId, allFrames: true }), FRAMES_S).catch(() => put({ tabId }));
    await scan();
  } catch {
    return notice(t('notice.notHere.title'));
  }
  render();
}

/** The tab the popup belongs to. `?tab=<id>` points it elsewhere, for the e2e suite. */
async function targetTab(): Promise<chrome.tabs.Tab | undefined> {
  const id = Number(new URLSearchParams(location.search).get('tab'));
  if (id) return chrome.tabs.get(id);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function notice(title: string, text = '', action?: string, fn?: () => void): void {
  $('boot').hidden = true;
  $('noticeTitle').textContent = title;
  $('noticeText').textContent = text;
  $('noticeText').hidden = !text;
  const b = $<HTMLButtonElement>('noticeBtn');
  b.hidden = !action;
  if (action && fn) {
    b.textContent = action;
    b.onclick = fn;
  }
  $('notice').hidden = false;
}

function render(): void {
  $('boot').hidden = true;
  const videos = allVideos();
  if (!videos.length) {
    notice(t('notice.none.title'), t('ai.why.notStarted'), t('notice.none.button'), async () => {
      $('notice').hidden = true;
      $('boot').hidden = false;
      await scan().catch(() => {});
      render();
    });
    return;
  }
  $('notice').hidden = true;
  const withSub = frames.find((f) => f.loaded);
  const withAi = frames.find((f) => f.ai && f.ai.phase !== 'idle');
  if (withSub?.loaded) {
    target = { frameId: withSub.frameId, vid: withSub.loaded.vid };
    loaded = withSub.loaded;
  } else if (withAi?.videos[0]) {
    target = { frameId: withAi.frameId, vid: withAi.videos[0].vid };
  } else {
    const playing = videos.find((v) => !v.paused) ?? videos[0];
    if (playing) target = { frameId: playing.frameId, vid: playing.vid };
  }
  renderVideos();
  renderNow();
  fillForm(bestHint());
  ready = true;
  openPage(page);
  $('fileBtn').hidden = false;
  near = frames.find((f) => f.frameId === target?.frameId)?.near ?? null;
  if (withAi?.ai?.phase === 'identified') {
    // Named while this was closed.
    const { title, pick } = withAi.ai;
    if (title && (loaded || pick)) fillFound(title);
    renderAi(pick ? withAi.ai : { phase: 'idle' });
    if (withAi.ai.checking) pollAi(true);
  } else {
    renderAi(withAi?.ai ?? { phase: 'idle' });
    if (withAi?.ai) pollAi();
  }
  setUpQuietly();
  watchBar();
  if (isResolvableForm()) void search();
  else $('q').focus();
}

/** The strongest guess any frame made; the top frame wins a tie. */
function bestHint(): MediaHint {
  const best = [...frames].sort(
    (a, b) => b.strength - a.strength || Number(b.top) - Number(a.top),
  )[0];
  detected = best?.hint ?? {};
  also = best?.also ?? [];
  return detected;
}

// ------------------------------------------------------------------ videos

function renderVideos(): void {
  const videos = allVideos();
  $('vlist').hidden = videos.length < 2;
  if (videos.length < 2) return;
  $('vlist').replaceChildren(
    ...videos.map((v, i) => {
      const on = target?.frameId === v.frameId && target.vid === v.vid;
      const b = el(
        'button',
        { cls: 'vrow', type: 'button' },
        el('span', { cls: 'vthumb' }),
        el('b', {}, t('videos.item', i + 1)),
        el('small', {}, v.duration ? clock(v.duration) : `${v.width} × ${v.height}`),
      );
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(on));
      b.onmouseenter = () =>
        void run([v.frameId], (id: number) => globalThis.__tsdb?.flash(id), [v.vid]);
      b.onclick = () => {
        target = { frameId: v.frameId, vid: v.vid };
        setUpQuietly();
        renderVideos();
        renderAi(currentAi);
        if (result) renderResults();
      };
      return b;
    }),
  );
}

function targetVideo() {
  return allVideos().find((v) => v.frameId === target?.frameId && v.vid === target?.vid);
}

// ------------------------------------------------------------------ search form

function fillForm(h: MediaHint): void {
  input('q').value = h.title ?? '';
  input('year').value = h.year ? String(h.year) : '';
  input('season').value = h.season !== undefined ? String(h.season) : '';
  input('episode').value = h.episode !== undefined ? String(h.episode) : '';
  fillLanguages(null);
}

/** The language the list is in. */
const listLang = () => (slot === 'second' && dual.lang) || lang;

function fillLanguages(counts: Record<string, number> | null): void {
  const codes = counts
    ? Object.keys(counts).sort((a, b) => (counts[b] ?? 0) - (counts[a] ?? 0))
    : [...COMMON];
  const options = (now: string) =>
    (codes.includes(now) || !now ? codes : [now, ...codes]).map((c) =>
      el('option', {
        value: c,
        // The one that is chosen stands in the search field, where there is little room.
        textContent:
          counts && c !== now ? `${languageLabel(c)} (${num(counts[c] ?? 0)})` : languageLabel(c),
        selected: c === now,
      }),
    );
  $('lang').replaceChildren(...options(listLang()));
  $('lang2').replaceChildren(
    el('option', { value: '', textContent: t('dual.none'), selected: !dual.lang }),
    ...options(dual.lang),
  );
}

function formHint(): MediaHint {
  const v = (id: string) => input(id).value.trim();
  const n = (id: string) => (/^\d+$/.test(v(id)) ? Number(v(id)) : undefined);
  const h: MediaHint = {};
  const title = v('q');
  const ttMatch = /\btt\d{6,9}\b/.exec(title);
  if (ttMatch) h.imdbId = ttMatch[0];
  else if (title) h.title = title;
  if (!ttMatch && chosen && title === chosen.name) {
    if (chosen.imdbId) h.imdbId = chosen.imdbId;
    if (chosen.seriesImdbId) h.seriesImdbId = chosen.seriesImdbId;
  } else if (!ttMatch && title === (detected.title ?? '')) {
    // The id the page gave is kept while the title is the one it came with.
    if (detected.imdbId) h.imdbId = detected.imdbId;
    if (detected.seriesImdbId) h.seriesImdbId = detected.seriesImdbId;
  }
  const year = n('year');
  const season = n('season');
  const episode = n('episode');
  if (year) h.year = year;
  if (season !== undefined) h.season = season;
  if (episode !== undefined) h.episode = episode;
  return h;
}

function isResolvableForm(): boolean {
  const h = formHint();
  return Boolean(h.imdbId || h.seriesImdbId || (h.title && h.title.length > 1));
}

/** The title that was found, or none. */
function titleMode(on: boolean): void {
  $('hero').hidden = !on;
  if (!on) {
    $('eps').hidden = true;
    closeSuggest();
  }
}

// ------------------------------------------------------------------ suggestions

let suggestTimer: ReturnType<typeof setTimeout> | undefined;
let suggestAbort: AbortController | null = null;
let suggestions: Suggestion[] = [];
let active = -1;

function onType(): void {
  typed = true;
  const q = input('q').value.trim();
  const go = $<HTMLButtonElement>('go');
  if (go.disabled) {
    // A search still running is for the old text: drop it.
    searchRun++;
    go.disabled = false;
    $('list').replaceChildren();
  }
  if (q !== (detected.title ?? '') && q !== chosen?.name) {
    // A new title: what the page said about the old one no longer applies.
    chosen = null;
    input('year').value = '';
    input('season').value = '';
    input('episode').value = '';
  }
  clearTimeout(suggestTimer);
  if (q.length < 2 || /^tt\d+$/.test(q)) {
    closeSuggest();
    return;
  }
  suggestTimer = setTimeout(() => void loadSuggest(q), 160);
}

async function loadSuggest(q: string): Promise<void> {
  suggestAbort?.abort();
  const ac = new AbortController();
  suggestAbort = ac;
  try {
    const got = await suggest(q, ac.signal);
    if (ac.signal.aborted || input('q').value.trim() !== q) return;
    suggestions = got;
    active = -1;
    renderSuggest();
  } catch {
    // Suggestions are a convenience: Search still works without them.
  }
}

function renderSuggest(): void {
  const list = $('suggest');
  const box = input('q');
  if (!suggestions.length) {
    closeSuggest();
    return;
  }
  list.replaceChildren(
    ...suggestions.map((s, i) => {
      const poster = el('span', { cls: 'poster' });
      const url = posterUrl(s.poster);
      if (url) poster.style.backgroundImage = `url("${url}")`;
      const kind = s.series
        ? `${s.series.name} · ${t('hero.episode', s.season ?? 0, s.episode ?? 0)}`
        : s.tv
          ? t('sugg.series')
          : t('sugg.film');
      const li = el(
        'li',
        { id: `sg${i}` },
        poster,
        el(
          'div',
          {},
          el('b', {}, s.name),
          el('small', {}, [s.year, kind].filter(Boolean).join(' · ')),
        ),
      );
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(i === active));
      li.onmousedown = (e) => e.preventDefault();
      li.onclick = () => choose(s);
      return li;
    }),
  );
  list.hidden = false;
  // What was found before waits out of sight while another title is picked.
  $('main').classList.add('picking');
  box.setAttribute('aria-expanded', 'true');
  if (active >= 0) box.setAttribute('aria-activedescendant', `sg${active}`);
  else box.removeAttribute('aria-activedescendant');
}

function closeSuggest(): void {
  clearTimeout(suggestTimer);
  suggestAbort?.abort();
  suggestions = [];
  active = -1;
  $('suggest').hidden = true;
  $('main').classList.remove('picking');
  input('q').setAttribute('aria-expanded', 'false');
  input('q').removeAttribute('aria-activedescendant');
}

function choose(s: Suggestion): void {
  closeSuggest();
  input('year').value = s.year ? String(s.year) : '';
  if (s.series) {
    chosen = { name: s.series.name, seriesImdbId: s.series.imdb };
    input('q').value = s.series.name;
    input('year').value = '';
    input('season').value = String(s.season ?? '');
    input('episode').value = String(s.episode ?? '');
  } else if (s.tv) {
    chosen = { name: s.name, seriesImdbId: s.imdb };
    input('q').value = s.name;
    // A show picked by name: its episodes come next, the page's numbers if it named them.
    const same = detected.title && detected.title === s.name;
    input('season').value = same && detected.season !== undefined ? String(detected.season) : '';
    input('episode').value = same && detected.episode !== undefined ? String(detected.episode) : '';
  } else {
    chosen = { name: s.name, imdbId: s.imdb };
    input('q').value = s.name;
    input('season').value = '';
    input('episode').value = '';
  }
  posters.set(s.series?.imdb ?? s.imdb, s.series ? (posters.get(s.series.imdb) ?? null) : s.poster);
  void search();
}

function suggestKeys(e: KeyboardEvent): void {
  if ($('suggest').hidden || !suggestions.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    const d = e.key === 'ArrowDown' ? 1 : -1;
    active = (active + d + suggestions.length) % suggestions.length;
    renderSuggest();
  } else if (e.key === 'Enter' && active >= 0) {
    e.preventDefault();
    const s = suggestions[active];
    if (s) choose(s);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeSuggest();
  }
}

// ------------------------------------------------------------------ search

async function search(): Promise<void> {
  const mine = ++searchRun;
  closeSuggest();
  const hint = formHint();
  if (!isResolvableForm()) {
    $('q').focus();
    return;
  }
  // A show with no episode picked yet: find it, then ask for the episode.
  const pickFirst = Boolean(hint.seriesImdbId) && hint.episode === undefined;
  $('results').hidden = false;
  $('list').replaceChildren(...[0, 1, 2].map(() => el('li', {}, el('div', { cls: 'skel' }))));
  setState(null);
  $<HTMLButtonElement>('go').disabled = true;
  const lookup = (h: MediaHint) => filesIn(h, listLang());
  try {
    let got: QueryResult;
    try {
      got = await lookup(hint);
    } catch (err) {
      // A tab often names the site, and a video's title often carries more than the film's:
      // try what else the page calls it, then both shorter.
      const byName = hint.title && !hint.imdbId && !hint.seriesImdbId ? hint.title : '';
      const others = byName === detected.title ? also : [];
      const names = [...others, ...[byName, ...others].flatMap((n) => (n ? shorterTitles(n) : []))];
      if ((err as SubtitleDbError)?.code !== 'not_found' || !names.length) throw err;
      got = await firstFound(
        names.map((title) => () => lookup({ ...hint, title })),
        err,
      );
      if (mine !== searchRun) return;
      const used = got.hint.title;
      if (used) input('q').value = used;
    }
    if (mine !== searchRun) return;
    result = got;
    shown = PAGE;
    renderTitle();
    // A show found by its name alone has its episodes to pick from, not show-level files.
    if (pickFirst || (got.title?.media_type === 'tv' && got.hint.episode === undefined)) {
      askEpisode();
    } else renderResults();
  } catch (err) {
    if (mine !== searchRun) return;
    result = null;
    titleMode(false);
    $('list').replaceChildren();
    const e = err as SubtitleDbError;
    if (e?.code === 'not_found') {
      // With a subtitle on, that the page's own name finds nothing is no news.
      setState(loaded && !typed ? null : t('res.noTitle'));
    } else {
      console.warn('SubtitleDB:', err);
      setState(t('res.down'), true);
    }
  } finally {
    if (mine === searchRun) $<HTMLButtonElement>('go').disabled = false;
  }
}

/** The first lookup that finds a title, in order; `notFound` if none does. */
async function firstFound(tries: (() => Promise<QueryResult>)[], notFound: unknown) {
  for (const tr of tries) {
    try {
      return await tr();
    } catch (err) {
      if ((err as SubtitleDbError)?.code !== 'not_found') throw err;
    }
  }
  throw notFound;
}

/** A show with no episode picked: no list. */
function askEpisode(): void {
  $('list').replaceChildren();
  setState(t('eps.pick'));
}

function setState(text: string | null, bad = false): void {
  const p = $('rstate');
  p.hidden = !text;
  p.textContent = text ?? '';
  p.classList.toggle('bad', bad);
}

// ------------------------------------------------------------------ the title

function isShow(ti: LookupTitle | null): boolean {
  return (
    ti?.media_type === 'tv' ||
    formHint().seriesImdbId !== undefined ||
    formHint().season !== undefined
  );
}

function renderTitle(): void {
  const ti = result?.title ?? null;
  if (!ti || ti.partial || !ti.name) {
    titleMode(false);
    return;
  }
  titleMode(true);
  const b = $('match').querySelector('b') as HTMLElement;
  b.dir = 'auto';
  b.textContent = ti.name;
  b.title = ti.name;
  heroLine(result?.hint ?? {});
  // A title page's address changes every month; the site's search opens it by its id.
  ($('site') as HTMLAnchorElement).href = `${SITE}/search?q=${ti.imdb}`;
  void paintPoster(ti);
  fillLanguages(ti.subtitle_languages ?? null);
  if (isShow(ti)) void renderEps(ti.imdb);
  else $('eps').hidden = true;
}

/** Beside the title: the episode when one is picked, else the year. */
function heroLine(h: MediaHint): void {
  const ti = result?.title;
  if (!ti) return;
  ($('match').querySelector('small') as HTMLElement).textContent =
    h.season !== undefined && h.episode !== undefined
      ? t('hero.episode', h.season, h.episode)
      : String(ti.year ?? '');
}

/** The poster: from the lookup when it has one, else from the suggestions for its name. */
async function paintPoster(ti: LookupTitle): Promise<void> {
  const set = (path: string | null) => {
    const small = posterUrl(path, 'w185');
    $('heroPoster').style.backgroundImage = small ? `url("${small}")` : '';
  };
  if (ti.poster_path !== undefined) posters.set(ti.imdb, ti.poster_path);
  if (posters.has(ti.imdb) && posters.get(ti.imdb)) return set(posters.get(ti.imdb) ?? null);
  set(null);
  try {
    const got = await suggest(ti.name);
    const hit = got.find((s) => s.imdb === ti.imdb || s.series?.imdb === ti.imdb);
    const path = hit?.series ? null : (hit?.poster ?? null);
    posters.set(ti.imdb, path);
    if (result?.title?.imdb === ti.imdb) set(path);
  } catch {
    // No poster is fine.
  }
}

async function renderEps(seriesImdb: string): Promise<void> {
  if (tree?.imdb !== seriesImdb) {
    try {
      tree = { imdb: seriesImdb, seasons: await seasons(seriesImdb) };
    } catch {
      $('eps').hidden = true;
      return;
    }
  }
  if (result?.title?.imdb !== seriesImdb) return;
  const all = tree.seasons;
  if (!all.length) {
    $('eps').hidden = true;
    return;
  }
  $('eps').hidden = false;
  const sNow = input('season').value;
  const eNow = input('episode').value;
  $('seasonChips').replaceChildren(
    ...all.map((s) => {
      const b = chip(t('eps.seasonShort', s.season), String(s.season) === sNow);
      b.title = t('eps.season', s.season);
      b.onclick = () => {
        if (input('season').value === String(s.season)) return;
        input('season').value = String(s.season);
        input('episode').value = '';
        void renderEps(seriesImdb);
        heroLine({});
        askEpisode();
      };
      return b;
    }),
  );
  const season = all.find((s) => String(s.season) === sNow);
  $('episodeChips').hidden = !season;
  if (!season) return;
  let current: HTMLButtonElement | null = null;
  $('episodeChips').replaceChildren(
    ...season.episodes.map((e) => {
      const on = String(e.episode) === eNow;
      const b = chip(on && e.name ? `${num(e.episode)} · ${e.name}` : num(e.episode), on);
      b.title = e.name ? `${t('eps.episode', e.episode)}: ${e.name}` : t('eps.episode', e.episode);
      b.onclick = () => {
        input('episode').value = String(e.episode);
        void search();
      };
      if (on) current = b;
      return b;
    }),
  );
  (current as HTMLButtonElement | null)?.scrollIntoView({ inline: 'center', block: 'nearest' });
}

function chip(label: string, on: boolean): HTMLButtonElement {
  const b = el('button', { type: 'button' }, label);
  b.setAttribute('role', 'radio');
  b.setAttribute('aria-checked', String(on));
  return b;
}

// ------------------------------------------------------------------ results

function fitOf(r: QuerySubtitle): Fit | null {
  return fitTo(r, targetVideo()?.file);
}

function fitTo(r: QuerySubtitle, file: string | undefined): Fit | null {
  return fit(
    { durationS: r.subtitle.duration_s, release: r.release },
    { duration: targetVideo()?.duration ?? 0, file },
  );
}

const shownId = () => (slot === 'second' ? loaded?.second?.id : loaded?.id);

function renderResults(): void {
  if (!result) return;
  const rows = byFit(result.results, fitOf);
  // When no file comes close (a trailer, a different cut), a row of zeros says nothing.
  const scored = rows.some((r) => (fitOf(r)?.score ?? 0) >= 20);
  const best = (r: QuerySubtitle) => r === rows[0] && (fitOf(r)?.score ?? 0) >= GOOD;
  $('list').replaceChildren(
    ...rows.slice(0, shown).map((r) => el('li', {}, resultRow(r, scored, best(r)))),
  );
  if (rows.length > shown) {
    const more = el('button', {
      cls: 'more',
      type: 'button',
      textContent: t('res.more', num(Math.min(PAGE, rows.length - shown))),
    });
    more.onclick = () => {
      shown += PAGE;
      renderResults();
    };
    $('list').append(el('li', {}, more));
  }
  if (!rows.length) {
    setState(t('res.noneLang', languageLabel(listLang())));
  } else setState(null);
}

function fitText(f: Fit): string {
  switch (f.why) {
    case 'same':
      return t('fit.same');
    case 'longer':
      return f.minutes ? t('fit.longer', num(f.minutes)) : t('fit.nearly');
    case 'shorter':
      return f.minutes ? t('fit.shorter', num(f.minutes)) : t('fit.nearly');
    case 'release':
      return t('fit.release');
    default:
      return '';
  }
}

function resultRow(r: QuerySubtitle, scored: boolean, best: boolean): HTMLButtonElement {
  const s = r.subtitle;
  const f = scored ? fitOf(r) : null;
  const release = r.release || r.label;
  const version = versionOf(release);
  const tags = [
    ...(best ? [el('span', { cls: 'chip best' }, t('res.best'))] : []),
    ...(r.hearingImpaired ? [el('span', { cls: 'chip' }, t('res.hi'))] : []),
  ];
  const more = [release, s.format.toUpperCase(), ...(s.duration_s ? [clock(s.duration_s)] : [])];
  const kids: Node[] = [];
  if (f) {
    const ring = el(
      'span',
      { cls: `ring ${f.score >= GOOD ? 'good' : f.score >= 55 ? 'fair' : 'poor'}` },
      String(f.score),
    );
    ring.style.setProperty('--p', String(f.score));
    const why = fitText(f);
    ring.title = why ? `${t('fit.score', f.score)}. ${why}` : t('fit.score', f.score);
    ring.setAttribute('aria-label', ring.title);
    kids.push(ring);
  }
  const on = shownId() === r.id;
  const mark = el('span', { cls: 'ra' });
  if (on) {
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', t('res.on'));
  }
  kids.push(
    el(
      'span',
      { cls: 'res-t' },
      el('span', { cls: 'rn' }, version || release, ...tags),
      ...(version ? [el('span', { cls: 'rm', dir: 'auto' }, release)] : []),
    ),
    mark,
  );
  const b = el('button', { cls: 'res', type: 'button', title: more.join(' · ') }, ...kids);
  if (on) b.setAttribute('aria-current', 'true');
  // The subtitle the row was listed for, wherever the list has moved to by then.
  const into = slot;
  const hint = result?.hint;
  b.onclick = () => void pick(b, r, into, hint);
  return b;
}

async function pick(
  b: HTMLButtonElement,
  r: QuerySubtitle,
  into: typeof slot,
  hint: MediaHint | undefined,
): Promise<void> {
  if (!target) return;
  const mine = ++secondRun;
  say2(null);
  b.setAttribute('aria-busy', 'true');
  try {
    const cues = await cuesOf(r);
    const req = { cues, label: r.release || r.label, language: r.language, id: r.id };
    if (into === 'second') {
      // Removed, or another one asked for, while this one loaded.
      if (mine === secondRun) await showSecond(req);
      return;
    }
    await show({ ...req, ...(hint ? { hint } : {}) });
    // Read by the e2e suite, which needs a line it knows the time of.
    (window as { __tsdbLast?: unknown }).__tsdbLast = { id: r.id, first: sortCues(cues)[0] };
    void chrome.storage.sync.set({ [KEY_LANG]: lang });
  } catch (err) {
    console.warn('SubtitleDB:', err);
    renderResults();
    setState(t('res.loadFail'), true);
    return;
  }
  renderResults();
}

/** Put cues on the target video, and take any other subtitle off every other frame. */
async function show(req: Omit<LoadRequest, 'vid'>): Promise<void> {
  if (!target) return;
  secondRun++;
  const tg = target;
  const others = frames.map((f) => f.frameId).filter((id) => id !== tg.frameId);
  if (others.length) await run(others, () => globalThis.__tsdb?.clear(), []).catch(() => {});
  const [res] = await run([tg.frameId], (r: LoadRequest) => globalThis.__tsdb?.load(r) ?? null, [
    { ...req, vid: tg.vid, cues: sortCues(req.cues) },
  ]);
  if (!res?.result) throw new Error(t('res.gone'));
  loaded = res.result;
  stopAiPoll();
  renderAi({ phase: 'idle' });
  say2(null);
  renderNow();
  // The language last shown second comes along, unless a second one that fits is there.
  const now = loaded.second;
  if (dual.lang && dual.lang !== loaded.language && !(now && (now.timed || !now.id))) {
    void autoSecond(false);
  }
}

// ------------------------------------------------------------------ the second subtitle

/** Put cues under (or over) the ones on screen. The content script times them. */
async function showSecond(req: Omit<SecondRequest, 'vid'>): Promise<void> {
  if (!target || !loaded) return;
  const [res] = await run(
    [target.frameId],
    (r: SecondRequest) => globalThis.__tsdb?.loadSecond(r) ?? null,
    [{ ...req, vid: loaded.vid }],
  );
  if (!res?.result) throw new Error(t('res.gone'));
  loaded = res.result;
  say2(null);
  renderNow();
}

/**
 * Finds the second subtitle by itself: the files that best fit the video and the first
 * file's release, then the one of them with the most lines that begin with the first one's.
 */
async function autoSecond(asked: boolean): Promise<void> {
  const mine = ++secondRun;
  const stale = () => mine !== secondRun || !loaded || !target;
  const hint = loaded?.hint ?? result?.hint ?? formHint();
  const show = hint.seriesImdbId || (!loaded?.hint && result?.title?.media_type === 'tv');
  if (!(hint.imdbId || hint.seriesImdbId || hint.title) || (show && hint.episode === undefined)) {
    if (asked) say2(t('dual.needTitle'));
    return;
  }
  const language = dual.lang;
  say2(t('res.loading'));
  try {
    const got = await filesIn(hint, language);
    if (stale()) return;
    const release = loaded?.id ? loaded.label : targetVideo()?.file;
    const rows = byFit(got.results, (r) => fitTo(r, release)).slice(0, TRIES);
    let best: { score: number; row: QuerySubtitle; cues: Cue[] } | null = null;
    let failed: unknown = null;
    for (const row of rows) {
      let cues: Cue[];
      try {
        cues = await cuesOf(row);
      } catch (err) {
        failed = err;
        continue;
      }
      if (stale() || !target) return;
      const [res] = await run([target.frameId], (c: Cue[]) => globalThis.__tsdb?.timing(c) ?? 0, [
        cues,
      ]);
      const score = res?.result ?? 0;
      if (!best || score > best.score) best = { score, row, cues };
      if (score >= CLOSE) break;
    }
    if (stale()) return;
    if (!best) {
      if (failed) throw failed;
      say2(t('res.noneLang', languageLabel(language)));
      return;
    }
    const { row, cues } = best;
    await showSecond({ cues, label: row.release || row.label, language: row.language, id: row.id });
    if (slot === 'second' && result) renderResults();
  } catch (err) {
    if (mine !== secondRun) return;
    const none = (err as SubtitleDbError)?.code === 'not_found';
    if (!none) console.warn('SubtitleDB:', err);
    say2(none ? t('res.noneLang', languageLabel(language)) : t('res.loadFail'), !none);
  }
}

function say2(text: string | null, bad = false): void {
  const p = $('state2');
  p.hidden = !text;
  p.textContent = text ?? '';
  p.classList.toggle('bad', bad);
}

function saveDual(next: Partial<Dual>): void {
  dual = readDual({ ...dual, ...next });
  void chrome.storage.sync.set({ [KEY_DUAL]: dual });
}

/** Which subtitle the list picks a file for. */
function setSlot(s: typeof slot): void {
  if (slot === s) return;
  slot = s;
  // The list on screen is the other one's.
  result = null;
  $('list').replaceChildren();
  setState(null);
  renderSlots();
  if (isResolvableForm()) void search();
}

function renderSlots(): void {
  $('slots').hidden = !loaded || !dual.lang;
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name=slot]')) {
    r.checked = r.value === slot;
  }
}

function renderSecond(): void {
  const s = loaded?.second ?? null;
  $('add2').hidden = Boolean(s);
  $('now2').hidden = !s;
  // The first one can be in the language kept for the second: nothing is shown second then.
  $<HTMLSelectElement>('lang2').value = dual.lang === loaded?.language ? '' : dual.lang;
  if (!s) return;
  $('label2').textContent = s.label;
  $('meta2').textContent = [
    s.id ? languageLabel(s.language) : t('now.fromFile'),
    ...(s.timed ? [] : [t('dual.untimed')]),
  ].join(' · ');
  $('offset2').textContent = formatOffset(s.offsetMs);
  $('reset2').hidden = !s.offsetMs;
  const hide = $('hide2');
  hide.setAttribute('aria-pressed', String(s.hidden));
  const label = s.hidden ? t('dual.show') : t('dual.hide');
  hide.title = label;
  hide.setAttribute('aria-label', label);
}

// ------------------------------------------------------------------ what is on screen

function renderNow(): void {
  $('now').hidden = !loaded;
  renderSync();
  if (!loaded) setSlot('first');
  renderSlots();
  if (!loaded) return;
  renderSecond();
  $('nowLabel').textContent = loaded.label;
  renderMeta();
  $('nowOffset').textContent = formatOffset(loaded.autoMs + loaded.offsetMs);
  $('nowReset').hidden = !loaded.offsetMs && !loaded.autoMs && !loaded.second?.heard;
  const hide = $('nowHide');
  hide.setAttribute('aria-pressed', String(loaded.hidden));
  const label = loaded.hidden ? t('now.show') : t('now.hide');
  hide.title = label;
  hide.setAttribute('aria-label', label);
}

function renderMeta(): void {
  if (!loaded) return;
  const own =
    loaded.id || loaded.label === t('ai.title')
      ? languageLabel(loaded.language)
      : t('now.fromFile');
  const to = near?.translation?.to;
  $('nowMeta').textContent = to ? `${own} → ${languageLabel(to)}` : own;
}

async function onTarget<T>(
  fn: (arg: T) => Loaded | null | undefined | Promise<Loaded | null>,
  arg: T,
): Promise<void> {
  if (!target) return;
  const [res] = await run([target.frameId], fn, [arg]).catch(() => []);
  loaded = (res?.result as Loaded | null | undefined) ?? null;
  was = undefined;
  renderNow();
  if (result) renderResults();
}

// ------------------------------------------------------------------ AI subtitles

let currentAi: AiStatus = { phase: 'idle' };

/** The same as in the menu on the video, from the same code. */
const runView = new RunView();
const progress = new ProgressView();
let near: Near | null = null;

/** How a run ended. */
function aiText(s: AiStatus): string {
  switch (s.phase) {
    case 'identified':
      return s.title?.name ? t(s.pick ? 'find.pick' : 'find.found', s.title.name) : '';
    case 'complete':
      return t('ai.done');
    case 'translated':
      return t('tr.done', languageLabel(s.to));
    case 'unknown':
      if (asksAbout(s).length) return question(asksAbout(s));
      return t(s.late ? 'find.late' : 'find.none');
    case 'error':
    case 'synced':
      return t(s.message);
    default:
      return '';
  }
}

/** What runs on the video, and until then what can. */
function renderAi(s: AiStatus): void {
  currentAi = s;
  renderSync();
  const v = targetVideo();
  // What auto sync came to is told beside its button.
  const mine: AiStatus = s.phase === 'synced' ? { phase: 'idle' } : s;
  const line = runView.show(mine);
  const running = Boolean(line);
  // The words on the video, or what they will be in a moment.
  const none = { told: '', fresh: false, lines: false, first: null };
  const label = near?.label ?? labelFor(mine, none).text;
  $('ai').hidden = !running;
  $('aiTitle').hidden = !label || label === line;
  $('aiTitle').textContent = label;
  $('tools').hidden = !v;
  for (const [id, on] of [
    ['findBtn', running && Boolean(mine.find)],
    ['aiStart', running && !mine.find && !/^(translating|syncing)$/.test(mine.phase)],
  ] as const) {
    $<HTMLButtonElement>(id).disabled = Boolean(v?.aiBlocked) || on;
    $(id).classList.toggle('busy', on);
  }
  renderTr(mine);
  const far = progressOf(mine);
  $('aiMore').hidden = !far;
  const more = Boolean(far) && $('aiMore').getAttribute('aria-expanded') === 'true';
  progress.el.hidden = !more;
  if (far && more) progress.show(far, near ?? { lines: [], at: 0 });
  // Of a broadcast no file is known.
  $('findBtn').hidden = Boolean(v?.live);
  const text = running ? '' : aiText(mine) || (v?.aiBlocked ? t(v.aiBlocked) : '');
  // What it is translated into stands right above.
  $('aiText').hidden = !text || (mine.phase === 'translated' && !$('tr').hidden);
  $('aiText').textContent = text;
  $('aiText').classList.toggle('bad', mine.phase === 'error');
  $('aiText').classList.toggle('found', /^(identified|translated)$/.test(mine.phase));
  const asks = asksAbout(mine).length > 0;
  $('aiText').classList.toggle('none', mine.phase === 'unknown' && !asks);
  $('aiText').classList.toggle('asks', asks);
  $('aiTitle').classList.toggle('asks', asks);
}

/** The viewer searched, not the popup by itself. */
let typed = false;
let trOpen = false;
/** What it was translated into when last looked at. */
let trInto: string | null = null;

/** AI translation of what is on the video: the button, and what it asks. */
function renderTr(s: AiStatus): void {
  const n = near?.translation ?? null;
  const on = s.phase === 'translating';
  const btn = $<HTMLButtonElement>('trBtn');
  btn.hidden = !n?.can;
  btn.disabled = on;
  btn.classList.toggle('busy', on);
  const q = n?.question ?? null;
  const to = n?.to ?? (on ? s.to : null);
  // What is translated has its Stop in sight.
  if (n) {
    if (to && !trInto) trOpen = true;
    if (!n.can) trOpen = false;
    trInto = to;
    fillTr(n, to);
  }
  $('trStop').hidden = !to;
  $('trPick').classList.toggle('on', Boolean(to));
  // One Stop is enough.
  $('aiStop').hidden = on && trOpen;
  $('tr').hidden = !n?.can || (!trOpen && !q);
  btn.setAttribute('aria-expanded', String(!$('tr').hidden));
  $('trPick').hidden = Boolean(q);
  $('trAsk').hidden = !q;
  if (q) {
    $('trHas').textContent = t('tr.has', languageLabel(q.to));
    $('trTitle').textContent = q.title;
  }
  if (loaded) renderMeta();
}

function openTr(): void {
  const n = near?.translation;
  if (!n) return;
  trOpen = !trOpen;
  renderTr(currentAi);
}

/** The languages there are, drawn anew only when they are others: the list may be open. */
function fillTr(n: Translation, to: string | null): void {
  const select = $<HTMLSelectElement>('trTo');
  const codes = [...new Set([n.next, ...COMMON])].filter((c) => !sameLanguage(c, n.from));
  codes.sort((x, y) => COMMON.indexOf(x) - COMMON.indexOf(y));
  if (select.dataset.codes !== codes.join()) {
    select.dataset.codes = codes.join();
    select.replaceChildren(
      new Option(t('dual.none'), ''),
      ...codes.map((c) => new Option(languageLabel(c), c)),
    );
  }
  if (document.activeElement !== select) select.value = to ?? '';
}

/** Something of the content script that shows in what it says next. */
async function onVideo<A extends unknown[]>(fn: (...a: A) => void, ...args: A): Promise<void> {
  if (!target) return;
  await run([target.frameId], fn, args).catch(() => {});
  await onScreen();
  pollAi();
}

/** Auto sync of the subtitle on screen, for a video whose sound can be read. */
function renderSync(): void {
  const s = currentAi;
  const on = s.phase === 'syncing';
  $('syncRow').hidden =
    !loaded || targetVideo()?.aiBlocked !== null || targetVideo()?.live === true;
  $<HTMLButtonElement>('syncBtn').disabled = on;
  $('syncBtn').classList.toggle('busy', on);
  $('syncSpin').hidden = !on;
  $('syncText').textContent = syncSaid(s);
  const done = !on && inSync(loaded);
  $('syncTick').hidden = !done;
  $('syncBtn').setAttribute('aria-label', syncName(done));
}

/** That it is in time is not said any longer than it is so. */
const syncSaid = (s: AiStatus) =>
  s.phase === 'synced' && (!s.ok || inSync(loaded)) ? aiText(s) : '';

async function runSync(): Promise<void> {
  if (!target || !loaded) return;
  near = null;
  renderAi({ phase: 'syncing' });
  const [res] = await run([target.frameId], (vid: number) => globalThis.__tsdbAi?.sync(vid), [
    loaded.vid,
  ]).catch(() => []);
  renderAi(res?.result ?? { phase: 'synced', ok: false, message: 'ai.err' });
  pollAi();
}

/**
 * The bar on the video starts the same things as the popup, so it is given what they need:
 * on the video the popup is for, and on no other.
 */
async function setUp(): Promise<void> {
  if (!target) return;
  const { frameId, vid } = target;
  const others = frames.map((f) => f.frameId).filter((id) => id !== frameId);
  if (others.length) await run(others, () => globalThis.__tsdb?.setup(null), []).catch(() => {});
  await injectAi(frameId);
  const setup: Setup = {
    vid,
    locale: locale(),
    words: messages(),
    languages: [lang],
    quality: settings.quality,
    spoken: settings.spoken,
  };
  await run([frameId], (s: Setup) => globalThis.__tsdb?.setup(s), [setup]);
  // It is open to start something, as a rule.
  await run([frameId], (v: number) => globalThis.__tsdbAi?.warm(v), [vid]);
}

const setUpQuietly = () =>
  void setUp().catch((err) => console.warn('SubtitleDB: no bar on the video', err));

const injectAi = (frameId: number) =>
  chrome.scripting.executeScript({
    ...NOW,
    target: { tabId, frameIds: [frameId] },
    files: ['ai.js'],
  });

/** Runs one of ai.ts's two jobs on the video. */
async function runAi(find: boolean): Promise<void> {
  if (!target) return;
  const tg = target;
  near = null;
  renderAi({
    phase: 'loading',
    step: 'engine',
    loaded: 0,
    total: 0,
    quality: settings.quality,
    find,
  });
  try {
    await injectAi(tg.frameId);
    const spoken = find ? '' : settings.spoken;
    const req = { vid: tg.vid, spoken, languages: [lang] };
    const [res] = find
      ? await run([tg.frameId], (r: FindStart) => globalThis.__tsdbAi?.find(r) ?? null, [req])
      : await run([tg.frameId], (r: AiStart) => globalThis.__tsdbAi?.start(r) ?? null, [
          { ...req, quality: settings.quality },
        ]);
    // What was written stays until the film is known.
    if (find) await onScreen();
    else {
      loaded = null;
      renderNow();
    }
    renderAi(res?.result ?? { phase: 'error', message: 'ai.err', find });
    pollAi();
  } catch (err) {
    console.warn('SubtitleDB:', err);
    renderAi({ phase: 'error', message: 'ai.err', find });
  }
}

/** The subtitle on the video by now. */
async function onScreen(): Promise<void> {
  await scan().catch(() => {});
  loaded = frames.find((f) => f.loaded)?.loaded ?? null;
  near = frames.find((f) => f.frameId === target?.frameId)?.near ?? null;
  renderNow();
  renderTr(currentAi);
}

async function stopAi(): Promise<void> {
  stopAiPoll();
  if (currentAi.phase === 'translating') return onVideo(() => globalThis.__tsdb?.original());
  if (target) await run([target.frameId], () => globalThis.__tsdbAi?.finish(), []).catch(() => {});
  renderAi({ phase: 'idle' });
  await onScreen();
}

/** What runs is looked at this often. */
const POLL_MS = 150;

/** `named`: the film was named and is shown so, while its later lines are being checked. */
function pollAi(named = false): void {
  stopAiPoll();
  aiTimer = setInterval(async () => {
    if (!target) return;
    const [res] = await run(
      [target.frameId],
      () => ({ s: globalThis.__tsdb?.status(), near: globalThis.__tsdb?.near() ?? null }),
      [],
    ).catch(() => []);
    if (!aiTimer) return;
    const s = res?.result?.s ?? { phase: 'idle' as const };
    near = res?.result?.near ?? null;
    if (s.phase === 'identified') {
      if (!s.checking) stopAiPoll();
      if (named) return;
      named = true;
      return found(s.title, s.pick);
    }
    if (/^(idle|error|complete|unknown|synced|translated)$/.test(s.phase)) stopAiPoll();
    // It was another episode, and is off again.
    // Or auto sync has moved the lines, and goes on listening.
    const moved = s.phase === 'syncing' && loaded && near && near.autoMs !== loaded.autoMs;
    if (named || moved || /^(synced|complete|idle)$/.test(s.phase)) await onScreen();
    named = false;
    renderAi(s);
  }, POLL_MS);
}

/** What the video had at the last look. None after a change from here. */
let was: string | undefined;

/** What is started, stopped or picked on the video shows here as well. */
function watchBar(): void {
  const look = () => {
    const t = globalThis.__tsdb;
    if (!t) return;
    const by = t.near();
    return { s: t.status(), by, on: JSON.stringify([t.scan().loaded, by?.translation]) };
  };
  setInterval(async () => {
    if (aiTimer || !target) return;
    const [res] = await run([target.frameId], look, []).catch(() => []);
    if (aiTimer || !res?.result) return;
    const { s, by, on } = res.result;
    // It may have changed before the first look, too.
    const other = on !== (was ?? JSON.stringify([loaded, near?.translation]));
    was = on;
    near = by;
    // Named between two looks, by the address of the page.
    const at = s.phase === 'identified' && other && currentAi.phase !== 'identified';
    if (at || /^(loading|listening|live|hearing|syncing|translating)$/.test(s.phase)) {
      renderAi(s);
      pollAi();
    } else if (other) {
      if (/^(translated|synced)$/.test(currentAi.phase)) renderAi(s);
      await onScreen();
    } else if (s.phase === 'unknown' && asksAbout(currentAi).length > asksAbout(s).length) {
      // There was no subtitle of what it asked about.
      renderAi(s);
    }
  }, 1000);
}

/** The film is known, and its subtitle is on the video already. Of a show the episode is picked. */
async function found(title: FoundTitle | null, pick = false): Promise<void> {
  await scan().catch(() => {});
  loaded = frames.find((f) => f.loaded)?.loaded ?? null;
  renderAi({ phase: 'identified', title, pick });
  renderNow();
  if (!title) return;
  fillFound(title);
  void search();
}

function fillFound({ name, hint }: FoundTitle): void {
  chosen = {
    name: name || hint.imdbId || hint.seriesImdbId || '',
    ...(hint.imdbId ? { imdbId: hint.imdbId } : {}),
    ...(hint.seriesImdbId ? { seriesImdbId: hint.seriesImdbId } : {}),
  };
  input('q').value = chosen.name;
  input('year').value = '';
  input('season').value = String(hint.season ?? '');
  input('episode').value = String(hint.episode ?? '');
}

function stopAiPoll(): void {
  clearInterval(aiTimer);
  aiTimer = undefined;
}

// ------------------------------------------------------------------ pages

type PageName = 'look' | 'settings';
let page: PageName | null = null;
/** There is a video, so there is something to search for. */
let ready = false;

function openPage(p: PageName | null): void {
  page = p;
  document.body.classList.toggle('paged', Boolean(p));
  $('main').hidden = Boolean(p);
  $('foot').hidden = Boolean(p);
  $('look').hidden = p !== 'look';
  $('settings').hidden = p !== 'settings';
  $('backBtn').hidden = !p;
  $('search').hidden = Boolean(p) || !ready;
  $('navTitle').hidden = !$('search').hidden;
  $('navTitle').textContent =
    p === 'look' ? t('style.title') : p === 'settings' ? t('settings.title') : 'SubtitleDB';
  $('lookBtn').setAttribute('aria-expanded', String(p === 'look'));
  $('setBtn').setAttribute('aria-expanded', String(p === 'settings'));
  if (p === 'look') renderLook();
  if (p === 'settings') renderSettings();
  window.scrollTo(0, 0);
}

// ------------------------------------------------------------------ style

function renderLook(): void {
  const set = (id: string, v: number, text: string) => {
    const r = input(id);
    r.value = String(v);
    const lo = Number(r.min);
    const hi = Number(r.max);
    r.style.setProperty('--fill-pct', `${((v - lo) / (hi - lo)) * 100}%`);
    $(`${id}Out`).textContent = text;
  };
  set('lkSize', style.size, `${style.size.toFixed(1)}%`);
  set('lkBottom', style.bottom, `${style.bottom}%`);
  set('lkBox', style.box, `${Math.round(style.box * 100)}%`);
  $<HTMLSelectElement>('lkFont').value = style.font;
  $<HTMLSelectElement>('lkEdge').value = style.edge;
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name=weight]')) {
    r.checked = Number(r.value) === style.weight;
  }
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name=color]')) {
    r.checked = r.value === style.color;
  }
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name=boxColor]')) {
    r.checked = r.value === style.boxColor;
  }
  const p = presetOf(style);
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-preset]')) {
    b.setAttribute('aria-pressed', String(b.dataset.preset === p));
  }
  const px = Math.max(12, ((92 * style.size) / 100) * 2.2);
  const n = Number.parseInt(style.boxColor.slice(1), 16);
  const sample = (s: HTMLElement, color: string, size: number) => {
    s.style.color = color;
    s.style.fontFamily = FAMILY[style.font];
    s.style.fontWeight = String(style.weight);
    s.style.textShadow = edgeShadow(style.edge);
    s.style.fontSize = `${size.toFixed(1)}px`;
    s.style.background = `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${style.box})`;
  };
  sample($('lkSample'), style.color, px);

  set('lkSize2', dual.size, `${Math.round(dual.size * 100)}%`);
  $<HTMLSelectElement>('lkPlace').value = dual.place;
  input('lkBlur').checked = dual.blur;
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name=color2]')) {
    r.checked = r.value === dual.color;
  }
  const s2 = $('lkSample2');
  sample(s2, secondColor(style, dual), px * dual.size);
  s2.hidden = !dual.lang && !loaded?.second;
  s2.style.order = dual.place === 'below' ? '1' : '-1';
  s2.style.marginBottom = dual.place === 'top' ? 'auto' : '';
}

function saveLook2(next: Partial<Dual>): void {
  saveDual(next);
  renderLook();
}

function saveStyle(next: Partial<Style>): void {
  style = readStyle({ ...style, ...next });
  renderLook();
  // Every frame's content script listens for this key and redraws.
  void chrome.storage.sync.set({ [KEY_STYLE]: style });
}

function swatches(
  id: string,
  name: string,
  colors: readonly string[],
  save: (c: string) => void,
): void {
  const box = el('div');
  for (const c of colors) {
    const r = el('input', { type: 'radio', name, value: c });
    r.setAttribute('aria-label', t(COLOR_NAMES[c] ?? c));
    r.onchange = () => save(c);
    const l = el('label', { title: t(COLOR_NAMES[c] ?? c) }, r);
    l.style.setProperty('--sw', c);
    box.append(l);
  }
  $(id).append(box);
}

// ------------------------------------------------------------------ settings

function applyTheme(): void {
  document.documentElement.dataset.theme = settings.theme;
}

function saveSettings(next: Partial<Settings>): void {
  settings = readSettings({ ...settings, ...next });
  void chrome.storage.sync.set({ [KEY_SETTINGS]: settings });
}

function renderSettings(): void {
  $<HTMLSelectElement>('theme').value = settings.theme;
  $<HTMLSelectElement>('uiLang').value = settings.ui;
  $<HTMLSelectElement>('hiMode').value = settings.hi;
  input('barOn').checked = settings.bar && !frames.some((f) => f.closed);
  $<HTMLSelectElement>('quality').value = settings.quality;
  $<HTMLSelectElement>('spoken').value = settings.spoken;
  input('diagnostics').checked = settings.diagnostics;
  input('helpTranslate').checked = settings.helpTranslate;
}

/** Each interface language named in itself, as a language menu does. */
function endonym(l: string): string {
  try {
    const n = new Intl.DisplayNames([bcp47(l)], { type: 'language' }).of(bcp47(l)) ?? l;
    return n.charAt(0).toLocaleUpperCase(bcp47(l)) + n.slice(1);
  } catch {
    return l;
  }
}

// ------------------------------------------------------------------ files

async function loadFile(f: File, into: typeof slot): Promise<void> {
  try {
    const text = await f.text();
    const ext = /\.([a-z0-9]+)$/i.exec(f.name)?.[1]?.toLowerCase() ?? '';
    const head = text.trimStart().slice(0, 16);
    const format = /^WEBVTT/.test(head)
      ? 'vtt'
      : /^\[Script Info\]/i.test(head)
        ? 'ass'
        : ['srt', 'vtt', 'ass', 'ssa'].includes(ext)
          ? ext
          : 'srt';
    let cues: Cue[];
    try {
      cues = parseVtt(toVtt(text, format));
    } catch {
      throw new Error(t('file.notSub'));
    }
    if (!cues.length) throw new Error(t('file.notSub'));
    if (into === 'second') {
      secondRun++;
      // Its language is not known, so none is claimed.
      await showSecond({ cues: sortCues(cues), label: f.name, language: '', id: 0 });
    } else await show({ cues, label: f.name, language: corpusLanguage(lang), id: 0 });
  } catch (err) {
    const why = (err as Error)?.message || t('file.notSub');
    if (into === 'second') return say2(why, true);
    $('results').hidden = false;
    setState(why, true);
  }
}

// ------------------------------------------------------------------ wiring

function wireStatic(): void {
  $('search').addEventListener('submit', (e) => {
    e.preventDefault();
    typed = true;
    void search();
  });
  input('q').addEventListener('input', onType);
  input('q').addEventListener('keydown', suggestKeys);
  input('q').addEventListener('blur', () => setTimeout(closeSuggest, 120));
  input('q').addEventListener('focus', () => input('q').select());
  // Chosen in the menu on the video.
  chrome.storage.onChanged.addListener((changes, area) => {
    // The second language may be chosen on the video.
    if (area === 'sync' && changes[KEY_DUAL]) dual = readDual(changes[KEY_DUAL].newValue);
    const now = changes[KEY_LANG]?.newValue;
    if (area !== 'sync' || typeof now !== 'string' || now === lang) return;
    lang = now;
    fillLanguages(null);
    if (isResolvableForm()) void search();
  });
  $('lang').addEventListener('change', () => {
    const picked = $<HTMLSelectElement>('lang').value;
    if (slot === 'second') {
      saveDual({ lang: picked });
      secondRun++;
      say2(null);
    } else {
      lang = picked;
      void chrome.storage.sync.set({ [KEY_LANG]: lang });
      setUpQuietly();
    }
    if (isResolvableForm()) void search();
  });
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-shift]')) {
    b.onclick = () =>
      void onTarget(
        (ms: number) => globalThis.__tsdb?.offset(ms),
        (loaded?.offsetMs ?? 0) + Number(b.dataset.shift),
      );
  }
  $('nowReset').onclick = () => void onTarget(() => globalThis.__tsdb?.reset(), 0);
  $('nowHide').onclick = () =>
    void onTarget((h: boolean) => globalThis.__tsdb?.hide(h), !loaded?.hidden);
  $('nowRemove').onclick = async () => {
    if (target) await run([target.frameId], () => globalThis.__tsdb?.clear(), []).catch(() => {});
    loaded = null;
    renderNow();
    if (result) renderResults();
  };

  // The second subtitle.
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name=slot]')) {
    r.onchange = () => setSlot(r.value as typeof slot);
  }
  $('lang2').onchange = () => {
    saveDual({ lang: $<HTMLSelectElement>('lang2').value });
    secondRun++;
    say2(null);
    if (!dual.lang) setSlot('first');
    else void autoSecond(true);
    renderSlots();
  };
  const shift2 = (ms: number) =>
    void onTarget((v: number) => globalThis.__tsdb?.offsetSecond(v), ms);
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-shift2]')) {
    b.onclick = () => shift2((loaded?.second?.offsetMs ?? 0) + Number(b.dataset.shift2));
  }
  $('reset2').onclick = () => shift2(0);
  $('hide2').onclick = () =>
    void onTarget((h: boolean) => globalThis.__tsdb?.hideSecond(h), !loaded?.second?.hidden);
  $('remove2').onclick = () => {
    // Taken off on purpose: the next film starts with one subtitle again.
    saveDual({ lang: '' });
    secondRun++;
    say2(null);
    setSlot('first');
    void onTarget(() => globalThis.__tsdb?.clearSecond(), null);
  };

  // Pages.
  $('lookBtn').onclick = () => openPage(page === 'look' ? null : 'look');
  $('setBtn').onclick = () => openPage(page === 'settings' ? null : 'settings');
  $('backBtn').onclick = () => openPage(null);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && page) {
      e.preventDefault();
      openPage(null);
    }
  });

  // Style.
  const slider = (id: string, key: 'size' | 'bottom' | 'box') =>
    input(id).addEventListener('input', () => saveStyle({ [key]: Number(input(id).value) }));
  slider('lkSize', 'size');
  slider('lkBottom', 'bottom');
  slider('lkBox', 'box');
  swatches('lkColors', 'color', TEXT_COLORS, (color) => saveStyle({ color }));
  swatches('lkBoxColors', 'boxColor', BOX_COLORS, (boxColor) => saveStyle({ boxColor }));
  swatches('lkColors2', 'color2', TEXT_COLORS, (color) => saveLook2({ color }));
  input('lkSize2').addEventListener('input', () =>
    saveLook2({ size: Number(input('lkSize2').value) }),
  );
  $('lkPlace').onchange = () =>
    saveLook2({ place: $<HTMLSelectElement>('lkPlace').value as Dual['place'] });
  input('lkBlur').onchange = () => saveLook2({ blur: input('lkBlur').checked });
  $('lkFont').addEventListener('change', () =>
    saveStyle({ font: $<HTMLSelectElement>('lkFont').value as Style['font'] }),
  );
  $('lkEdge').addEventListener('change', () =>
    saveStyle({ edge: $<HTMLSelectElement>('lkEdge').value as Style['edge'] }),
  );
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name=weight]')) {
    r.onchange = () => saveStyle({ weight: Number(r.value) as Style['weight'] });
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-preset]')) {
    b.onclick = () => saveStyle(PRESETS[b.dataset.preset as Preset]);
  }
  $('lkReset').onclick = () => {
    saveDual({ ...DEFAULT_DUAL, lang: dual.lang });
    saveStyle(DEFAULT_STYLE);
  };

  // Settings.
  $('theme').onchange = () => {
    saveSettings({ theme: $<HTMLSelectElement>('theme').value as Settings['theme'] });
    applyTheme();
  };
  const ui = $<HTMLSelectElement>('uiLang');
  ui.replaceChildren(
    el('option', { value: '', textContent: t('theme.auto') }),
    ...LOCALES.map((l) => el('option', { value: l, textContent: endonym(l) })),
  );
  ui.onchange = async () => {
    saveSettings({ ui: ui.value });
    await chrome.storage.sync.set({ [KEY_SETTINGS]: settings });
    location.reload();
  };
  $('hiMode').onchange = () =>
    saveSettings({ hi: $<HTMLSelectElement>('hiMode').value === 'remove' ? 'remove' : 'show' });
  input('barOn').onchange = () => {
    const bar = input('barOn').checked;
    saveSettings({ bar });
    if (!bar || !frames.some((f) => f.closed)) return;
    for (const f of frames) f.closed = false;
    void run('all', () => globalThis.__tsdb?.reopen(), []).catch(() => {});
  };
  for (const id of ['diagnostics', 'helpTranslate'] as const)
    input(id).onchange = () => saveSettings({ [id]: input(id).checked });
  $('helpWhy').onclick = () => {
    const note = $('helpNote');
    note.hidden = !note.hidden;
    $('helpWhy').setAttribute('aria-expanded', String(!note.hidden));
  };

  // AI.
  $('quality').replaceChildren(
    ...(
      [
        ['fast', 44],
        ['balanced', 134],
        ['best', 346],
      ] as const
    ).map(([q, size]) =>
      el('option', { value: q, textContent: `${t(`ai.${q}`)} (${mb(size * 1e6)})` }),
    ),
  );
  $('quality').onchange = () => {
    saveSettings({ quality: $<HTMLSelectElement>('quality').value as AiStart['quality'] });
    setUpQuietly();
  };
  const spoken = $<HTMLSelectElement>('spoken');
  spoken.replaceChildren(
    el('option', { value: '', textContent: t('theme.auto') }),
    ...COMMON.filter((c) => !['ea', 'pb', 'zt'].includes(c)).map((c) =>
      el('option', { value: c, textContent: languageLabel(c) }),
    ),
  );
  $('aiStart').onclick = () => void runAi(false);
  $('site').prepend(logo());
  $('trBtn').onclick = openTr;
  const native = () => void onVideo(() => globalThis.__tsdb?.original());
  $('trStop').onclick = native;
  $<HTMLSelectElement>('trTo').onchange = (e) => {
    const select = e.target as HTMLSelectElement;
    const to = select.value;
    select.blur();
    if (!to) return native();
    const none = { loaded: 0, total: 0, ready: false, done: 0, count: 0 };
    renderAi({ phase: 'translating', to, search: true, ...none });
    void onVideo((code: string) => void globalThis.__tsdb?.translate(code), to);
  };
  for (const [id, use] of [
    ['trUse', true],
    ['trAnyway', false],
  ] as const)
    $(id).onclick = () => void onVideo((u: boolean) => globalThis.__tsdb?.answer(u), use);
  $('aiStop').onclick = () => void stopAi();
  /** It asked whether it is this one, or which. */
  const answer = (): boolean => {
    const offers = asksAbout(currentAi);
    const [one, more] = offers;
    if (!one) return false;
    if (more) {
      suggestions = offers;
      renderSuggest();
    } else {
      // Its files are listed here, and the best goes on the video.
      if (one.series || !one.tv)
        void onVideo((s: Suggestion) => void globalThis.__tsdb?.take(s), one);
      choose(one);
    }
    return true;
  };
  $('aiTitle').onclick = () => void answer();
  $('aiText').onclick = () => {
    if (answer() || currentAi.phase !== 'unknown') return;
    if (offersAi(currentAi)) return void runAi(false);
    input('q').focus();
    input('q').select();
  };
  const look = new CSSStyleSheet();
  look.replaceSync(RUN_CSS);
  document.adoptedStyleSheets = [look];
  $('ai').prepend(runView.el);
  $('ai').prepend($('aiTitle'));
  $('ai').append(progress.el);
  $('aiMore').onclick = () => {
    const b = $('aiMore');
    b.setAttribute('aria-expanded', String(b.getAttribute('aria-expanded') !== 'true'));
    renderAi(currentAi);
  };
  $('findBtn').onclick = () => void runAi(true);
  $('syncBtn').onclick = () => void runSync();
  spoken.onchange = () => {
    saveSettings({ spoken: spoken.value });
    setUpQuietly();
  };

  for (const [id, into] of [
    ['file', 'first'],
    ['file2', 'second'],
  ] as const) {
    input(id).addEventListener('change', () => {
      const f = input(id).files?.[0];
      // Emptied, so the same file can be picked again after it was removed.
      if (f) void loadFile(f, into).finally(() => (input(id).value = ''));
    });
  }
}

// ------------------------------------------------------------------ formatting

main().catch((err) => notice(t('notice.error.title'), String((err as Error)?.message ?? err)));
