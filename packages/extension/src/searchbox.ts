/**
 * The search on the video: a field in the menu's place with the titles under it. A film's
 * subtitle goes on at once; a show asks for its episode first. The number beside a title opens
 * the list of all it has. It lives in the overlay's
 * closed shadow root and asks the background script for everything, as a page may forbid both
 * the requests and the pictures.
 */
import type { MediaHint } from '@subtitledb/core';
import { versionOf } from './fit.js';
import { isRtl, languageLabel, num, t } from './i18n.js';
import { fullName } from './offers.js';
import { COMMON, type Counts, type FileRow } from './shared.js';
import type { Episode, Season, Suggestion } from './titles.js';

export interface SearchActions {
  /** The page's own name for the video, to begin with. */
  guess(): string;
  suggest(q: string): Promise<Suggestion[]>;
  seasons(imdb: string): Promise<Season[]>;
  poster(path: string): Promise<ImageBitmap | null>;
  /** How many subtitles the titles have that `suggest` finds. */
  counts(q: string): Promise<Counts>;
  /** What there is of a title in the language that is wanted. */
  files(hint: MediaHint): Promise<FileRow[]>;
  /** The one on the video, or 0. */
  now(): number;
  /** Outlives the box. */
  last: { picked: Picked | null };
  /** Puts the best subtitle on, or that one. What to say when it could not, or null. */
  pick(hint: MediaHint, name: string, id?: number): Promise<string | null>;
}

/** The list that the subtitle on the video was picked from, as each subtitle makes a new box. */
export interface Picked {
  id: number;
  q: string;
  titles: Suggestion[];
  season: { show: Show; all: Season[]; now: Season } | null;
  counts: Counts;
  /** Under which row it was open. */
  at: number;
  files: FileRow[];
  whole: boolean;
}

export const SEARCH_CSS = `
.panel{box-sizing:border-box;border-radius:10px;background:rgba(28,28,30,.92);color:#fff;
  box-shadow:0 0 0 .5px rgba(255,255,255,.14),0 6px 20px rgba(0,0,0,.35)}
.find{position:absolute;width:300px;display:flex;flex-direction:column;pointer-events:auto;overflow:hidden;
  text-align:start;font:400 12.5px/1.35 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,sans-serif;
  animation:find .16s ease-out}
@keyframes find{from{opacity:0;transform:translateY(-6px)}}
.find .top{display:flex;align-items:center;gap:6px;height:38px;padding:0 5px 0 4px;flex:none}
.find .in{display:flex;align-items:center;gap:4px;flex:none;height:26px;padding:0 8px;border-radius:999px;
  background:rgba(255,255,255,.1);cursor:pointer}
.find .in:hover{background:rgba(255,255,255,.18)}
.find .in:focus-within{outline:2px solid #0a84ff;outline-offset:1px}
.find .in svg{width:13px;height:13px;flex:none;stroke:currentColor;fill:none;stroke-width:1.6}
.find select{all:unset;box-sizing:border-box;max-width:84px;height:26px;line-height:26px;font-size:12px;font-weight:600;
  field-sizing:content;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}
.find option{background:#1c1c1e;color:#fff}
.find button{all:unset;box-sizing:border-box;cursor:pointer}
.find .back{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;
  border-radius:50%;flex:none}
.find .back:hover{background:rgba(255,255,255,.14)}
.find .back svg{width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;
  stroke-linejoin:round}
.find[dir=rtl] .back svg{transform:scaleX(-1)}
.find input{all:unset;flex:1;min-width:0;height:28px;font-size:13px;cursor:text;user-select:text}
.find input::placeholder{color:rgba(235,235,245,.45)}
.find input::selection{background:#0a84ff}
.find .spin{width:14px;height:14px;margin:0;flex:none;box-sizing:border-box;border-radius:50%;
  border:2px solid rgba(255,255,255,.25);border-top-color:#64b5ff;animation:spin .8s linear infinite}
.find .under{overflow-y:auto;overscroll-behavior:contain;padding:0 6px 6px;scrollbar-width:thin;
  scrollbar-color:rgba(255,255,255,.25) transparent;border-top:.5px solid rgba(255,255,255,.12)}
.find .under:empty{display:none}
.find ul{list-style:none;margin:0;padding:6px 0 0}
.find li{display:flex;align-items:center;gap:10px;padding:5px 8px;border-radius:10px;cursor:pointer}
.find li[aria-selected=true]{background:rgba(255,255,255,.13)}
.find li[aria-busy=true]{opacity:.55}
.find canvas{width:30px;height:44px;border-radius:5px;flex:none;background:rgba(255,255,255,.08)}
.find li div{min-width:0;flex:1}
.find li b,.find li small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.find li b{font-weight:600;font-size:13.5px}
.find li small{font-size:12px;color:rgba(235,235,245,.6)}
.find .more{display:flex;align-items:center;gap:2px;flex:none;height:26px;padding:0 6px 0 9px;border-radius:999px;
  background:rgba(255,255,255,.1);font-weight:600;font-size:12px;font-variant-numeric:tabular-nums}
.find .more span:empty{display:none}
.find .more:has(span:empty){padding:0 7px}
.find .more:hover{background:rgba(255,255,255,.22)}
.find .more svg{width:13px;height:13px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;
  stroke-linejoin:round;transition:transform .15s}
.find .more[aria-expanded=true] svg{transform:rotate(180deg)}
.find li.f{position:relative;gap:8px;margin-inline-start:30px;padding:6px 8px;border-radius:8px}
.find li.f::before{content:"";position:absolute;inset-block:0;inset-inline-start:-8px;width:1px;
  background:rgba(255,255,255,.16)}
.find li.f b{font-size:13px}
.find li.f svg{width:15px;height:15px;flex:none;visibility:hidden;stroke:#30d158;fill:none;stroke-width:2.4;
  stroke-linecap:round;stroke-linejoin:round}
.find li.f[aria-current]{background:rgba(48,209,88,.13)}
.find li.f[aria-current][aria-selected=true]{background:rgba(48,209,88,.22)}
.find li.f[aria-current] svg{visibility:visible}
.find li.all{padding-inline-start:31px;color:#64b5ff;font-weight:600}
.find li.note{cursor:default;color:rgba(235,235,245,.6)}
.find .tag{flex:none;padding:2px 7px;border-radius:999px;background:rgba(255,255,255,.12);font-size:11px;font-weight:600}
.find .tag.best{background:rgba(48,209,88,.2);color:#7ee69a}
.find .n{min-width:24px;text-align:center;color:rgba(235,235,245,.6);font-variant-numeric:tabular-nums}
.find .chips{display:flex;gap:6px;overflow-x:auto;padding:8px 2px 2px;scrollbar-width:none}
.find .chips button{flex:none;padding:4px 11px;border-radius:999px;background:rgba(255,255,255,.1);
  font-weight:600;font-size:12.5px}
.find .chips button:hover{background:rgba(255,255,255,.18)}
.find .chips button[aria-checked=true]{background:#fff;color:#000}
.find button:focus-visible{outline:2px solid #0a84ff;outline-offset:1px}
.find p{margin:0;padding:10px 8px 6px;color:rgba(235,235,245,.6)}
@media (prefers-reduced-motion:reduce){.find{animation:none}.find .more svg{transition:none}}
`;

/** After the last letter, in ms. */
const TYPED_MS = 160;
/** After the titles are there, as the next letter may bring others. */
const COUNT_MS = 400;
/** So many of a title's subtitles are listed at first. */
const FEW = 4;

type Row = {
  run: () => void;
  el: HTMLLIElement;
  /** Opens the list of its subtitles, or closes it. */
  more?: () => void;
  /** Writes how many there are on the button that does. */
  count?: () => void;
  /** Lists what it has under it. */
  show?: (files: FileRow[], whole: boolean, wrong?: string) => void;
};
/** The list that is open under a title. */
type Fold = {
  under: Row;
  hint: MediaHint;
  name: string;
  files: FileRow[];
  /** Not only the first few. */
  whole: boolean;
  rows: Row[];
  els: HTMLElement[];
};

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls = '',
  ...kids: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...kids);
  return e;
}

/** Under a title's name: what it is, and when. */
export function about(s: Suggestion): string {
  const kind = s.series
    ? s.name === s.series.name
      ? t('hero.episode', s.season ?? 0, s.episode ?? 0)
      : fullName(s)
    : t(s.tv ? 'sugg.series' : 'sugg.film');
  return [s.year, kind].filter(Boolean).join(' · ');
}

/** What to look up for a title, or null when it is a show and its episode is not known. */
export function hintOf(s: Suggestion): MediaHint | null {
  if (!s.series) return s.tv ? null : { imdbId: s.imdb };
  if (s.season === null || s.episode === null) return { imdbId: s.imdb };
  return { seriesImdbId: s.series.imdb, season: s.season, episode: s.episode };
}

type Show = Pick<Suggestion, 'imdb' | 'name'>;

export class SearchBox {
  readonly el = el('div', 'find panel');
  private readonly input = el('input');
  private readonly spin = el('span', 'spin');
  private readonly under = el('div', 'under');
  private readonly lang = el('select');
  private rows: Row[] = [];
  private active = 0;
  /** Answers to anything asked before this are late. */
  private asked = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The show whose episodes are listed. */
  private show: Show | null = null;
  private titles: Suggestion[] = [];
  /** The language that is listed. */
  private code = '';
  private season: Picked['season'] = null;
  private counts: Counts = {};
  private fold: Fold | null = null;
  /** The arrows went through the list last, not through the text. */
  private moved = false;

  constructor(
    private readonly on: SearchActions,
    private readonly faces: Record<'back' | 'language' | 'more' | 'on', SVGSVGElement>,
    /** It was closed. */
    private readonly closed: () => void,
    /** Subtitles are wanted in this language from now on. */
    language: (code: string) => void,
  ) {
    const back_ = el('button', 'back', faces.back);
    back_.type = 'button';
    back_.title = t('nav.back');
    back_.setAttribute('aria-label', t('nav.back'));
    back_.onclick = () => this.leave();
    this.input.type = 'text';
    this.input.spellcheck = false;
    this.input.autocomplete = 'off';
    this.input.placeholder = t('search.placeholder');
    this.input.dir = 'auto';
    this.input.setAttribute('role', 'combobox');
    this.input.setAttribute('aria-label', t('search.placeholder'));
    this.input.setAttribute('aria-expanded', 'false');
    this.input.oninput = () => this.typed();
    this.spin.hidden = true;
    this.el.setAttribute('role', 'search');
    this.lang.setAttribute('aria-label', t('res.lang'));
    this.lang.onchange = () => {
      this.input.focus({ preventScroll: true });
      language(this.lang.value);
    };
    const chosen = el('label', 'in', faces.language, this.lang);
    chosen.title = t('res.lang');
    this.el.append(el('div', 'top', back_, this.input, this.spin, chosen), this.under);
    // The field keeps the focus, and the player hears of nothing that is done in here.
    this.el.addEventListener('mousedown', (e) => {
      if (e.target !== this.input && !chosen.contains(e.target as Node)) e.preventDefault();
    });
    for (const e of ['click', 'mouseup', 'pointerup', 'wheel', 'touchstart', 'touchend'] as const)
      this.el.addEventListener(e, (x) => x.stopPropagation(), { passive: true });
    for (const e of ['input', 'beforeinput', 'paste', 'copy', 'cut', 'contextmenu'] as const)
      this.el.addEventListener(e, (x) => x.stopPropagation());
    this.el.hidden = true;
  }

  setLanguage(code: string): void {
    const codes = COMMON.includes(code) ? COMMON : [code, ...COMMON];
    this.lang.replaceChildren(...codes.map((c) => new Option(languageLabel(c), c)));
    this.lang.value = code;
    if (this.code === code) return;
    this.code = code;
    // What is listed is in the other language.
    this.refold();
    for (const r of this.rows) r.count?.();
  }

  /** The film that is on is looked up in another language, or there is none in that. */
  asks(on: boolean, none: string): void {
    if (on) {
      // Titles that are still to come would take the place of what is said then.
      clearTimeout(this.timer);
      this.asked++;
    }
    this.busy(on);
    if (none) this.tell(none);
  }

  get open(): boolean {
    return !this.el.hidden;
  }

  /**
   * Opens with the page's own guess, which the first letter typed replaces, or with the episodes
   * of a show, or with a few titles to choose from. After a pick from the list of a title it is
   * as it was, for another one.
   */
  start(show?: { imdb: string; name: string } | null, titles: Suggestion[] = []): void {
    this.el.hidden = false;
    const { picked } = this.on.last;
    if (!show && !titles.length && picked && picked.id === this.on.now()) {
      this.resume(picked);
      return;
    }
    this.show = null;
    this.titles = titles;
    this.input.value = show?.name ?? (titles.length ? '' : this.on.guess());
    this.list([]);
    this.input.focus({ preventScroll: true });
    this.input.select();
    if (show) void this.episodes(show);
    else if (titles.length) this.drawTitles();
    else if (this.input.value) void this.look();
  }

  /** As it was when the subtitle that is on was picked. */
  private resume(p: Picked): void {
    this.counts = p.counts;
    this.titles = p.titles;
    this.input.value = p.q;
    this.show = p.season?.show ?? null;
    if (p.season) this.drawSeason(p.season.show, p.season.all, p.season.now);
    else this.drawTitles();
    this.rows[p.at]?.show?.(p.files, p.whole);
    const on = this.rows.findIndex((r) => r.el.hasAttribute('aria-current'));
    this.mark(on, true);
    this.moved = true;
    this.input.focus({ preventScroll: true });
    this.input.select();
  }

  close(): void {
    if (!this.open) return;
    clearTimeout(this.timer);
    this.asked++;
    this.busy(false);
    this.el.hidden = true;
    this.closed();
  }

  /** A key pressed in here: moves through the list, picks, or goes back. */
  key(e: KeyboardEvent): void {
    // Enter ends a word in some languages, and is not a pick then.
    if (e.type !== 'keydown' || e.isComposing) return;
    const inField = (this.el.getRootNode() as ShadowRoot).activeElement === this.input;
    // The list of languages has keys of its own.
    if (!inField && e.target instanceof HTMLSelectElement) return;
    if (e.key === 'Escape') this.leave();
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const n = this.rows.length;
      if (n) this.mark((this.active + (e.key === 'ArrowDown' ? 1 : -1) + n) % n, true);
      this.moved = true;
    } else if (this.moved && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const open = (e.key === 'ArrowRight') !== isRtl();
      const row = this.rows[this.active];
      const { fold } = this;
      if (open && row !== fold?.under) row?.more?.();
      else if (!open && fold && row && (row === fold.under || fold.rows.includes(row))) {
        this.refold();
        this.mark(this.rows.indexOf(fold.under), true);
      }
    } else if (e.key === 'Enter' && inField) this.rows[this.active]?.run();
    else return;
    e.preventDefault();
  }

  /** One step back: from the episodes to the titles, and from those out. */
  private leave(): void {
    if (!this.show) {
      this.close();
      return;
    }
    this.asked++;
    this.busy(false);
    this.show = null;
    if (this.titles.length) this.drawTitles();
    else void this.look();
  }

  private typed(): void {
    clearTimeout(this.timer);
    this.show = null;
    this.moved = false;
    this.timer = setTimeout(() => void this.look(), TYPED_MS);
  }

  private async look(): Promise<void> {
    const q = this.input.value.trim();
    const mine = ++this.asked;
    if (q.length < 2) {
      this.busy(false);
      this.list([]);
      return;
    }
    this.busy(true);
    try {
      const got = await this.on.suggest(q);
      if (mine !== this.asked) return;
      this.titles = got;
      if (got.length) {
        this.drawTitles();
        void this.number(q);
      } else this.tell(t('res.noTitle'));
    } catch {
      if (mine === this.asked) this.tell(t('res.down'));
    }
    if (mine === this.asked) this.busy(false);
  }

  /** The button beside a title does without its number until then. */
  private async number(q: string): Promise<void> {
    await new Promise((r) => setTimeout(r, COUNT_MS));
    if (!this.open || this.input.value.trim() !== q) return;
    try {
      Object.assign(this.counts, await this.on.counts(q));
    } catch {
      return;
    }
    for (const r of this.rows) r.count?.();
  }

  private drawTitles(): void {
    this.season = null;
    this.list(
      this.titles.map((s) => {
        const picture = el('canvas');
        const { poster } = s;
        if (poster) void this.on.poster(poster).then((p) => p && paint(picture, p));
        const hint = hintOf(s);
        const named = s.series && s.name !== s.series.name;
        const name = named ? `${s.series?.name} · ${s.name}` : fullName(s);
        const row = this.row([picture, words(s.name, about(s))], () => {
          if (hint) void this.pick(hint, name);
          else void this.episodes(s);
        });
        return hint ? this.unfolds(row, hint, name, s.imdb) : row;
      }),
    );
  }

  private async episodes(s: Show): Promise<void> {
    const mine = ++this.asked;
    this.busy(true, true);
    try {
      const all = await this.on.seasons(s.imdb);
      if (mine !== this.asked) return;
      this.show = s;
      const [first] = all;
      if (first) this.drawSeason(s, all, first);
      else this.tell(t('res.noTitle'));
    } catch {
      if (mine === this.asked) this.tell(t('res.down'));
    }
    if (mine === this.asked) this.busy(false);
  }

  private drawSeason(s: Show, all: Season[], now: Season): void {
    this.season = { show: s, all, now };
    const chips = el('div', 'chips');
    chips.setAttribute('role', 'radiogroup');
    chips.setAttribute('aria-label', t('eps.seasons'));
    for (const x of all) {
      const b = el('button', '', t('eps.season', num(x.season)));
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(x === now));
      b.onclick = () => {
        this.input.focus({ preventScroll: true });
        this.drawSeason(s, all, x);
      };
      chips.append(b);
    }
    const row = (e: Episode) => {
      const hint = { seriesImdbId: s.imdb, season: now.season, episode: e.episode };
      const name = `${s.name} · ${t('hero.episode', now.season, e.episode)}`;
      const about = [
        el('span', 'n', num(e.episode)),
        words(e.name || t('eps.episode', num(e.episode))),
      ];
      return this.unfolds(
        this.row(about, () => void this.pick(hint, name)),
        hint,
        name,
      );
    };
    this.list(now.episodes.map(row), chips);
    chips
      .querySelector('[aria-checked=true]')
      ?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }

  /** Gives a title the button that opens the list of what it has. */
  private unfolds(row: Row, hint: MediaHint, name: string, imdb = ''): Row {
    const n = el('span');
    const b = el('button', 'more', n, this.faces.more.cloneNode(true));
    b.type = 'button';
    b.title = t('res.others');
    b.setAttribute('aria-expanded', 'false');
    row.more = () => void this.unfold(row, hint);
    row.show = (files, whole, wrong) => {
      this.fold = { under: row, hint, name, files, whole, rows: [], els: [] };
      // Those that are not for the player are left out of the list.
      if (files.length) n.textContent = num(files.length);
      this.drawFiles(whole, wrong);
    };
    row.count = () => {
      // Counted by its list.
      if (this.fold?.under === row) return;
      const all = this.counts[imdb];
      const here = all?.[this.lang.value] ?? 0;
      n.textContent = here ? num(here) : '';
      b.hidden = Boolean(all) && !here;
      b.setAttribute('aria-label', [t('res.others'), n.textContent].filter(Boolean).join(' '));
    };
    b.onclick = (e) => {
      e.stopPropagation();
      this.input.focus({ preventScroll: true });
      row.more?.();
    };
    row.el.append(b);
    row.count();
    return row;
  }

  private async unfold(under: Row, hint: MediaHint): Promise<void> {
    const again = this.fold?.under === under;
    this.refold();
    const mine = ++this.asked;
    this.mark(this.rows.indexOf(under));
    this.busy(!again, true);
    if (again) return;
    let files: FileRow[] = [];
    let wrong = '';
    try {
      files = await this.on.files(hint);
      if (!files.length) wrong = t('res.noneLang', languageLabel(this.lang.value));
    } catch {
      wrong = t('res.down');
    }
    if (mine !== this.asked) return;
    this.busy(false);
    under.show?.(files, false, wrong);
  }

  /** What is listed under the title, again or for the first time. */
  private drawFiles(whole: boolean, wrong = ''): void {
    const { fold } = this;
    if (!fold) return;
    const { under, files, hint, name } = fold;
    this.takeOut();
    fold.whole = whole;
    const now = this.on.now();
    const few = files.length > FEW + 1 && !whole;
    fold.rows = files
      .filter((f, i) => !few || i < FEW || f.id === now)
      .map((f) => {
        const tag = (text: string, cls = '') => el('span', `tag ${cls}`.trim(), text);
        const row = this.row(
          [
            this.faces.on.cloneNode(true),
            named(f.release),
            ...(f.best ? [tag(t('res.best'), 'best')] : []),
            ...(f.sounds ? [tag(t('res.hi'))] : []),
          ],
          () => void this.pick(hint, name, f.id),
        );
        row.el.classList.add('f');
        row.el.title = f.release;
        if (f.id === now) row.el.setAttribute('aria-current', 'true');
        return row;
      });
    if (few) {
      const rest = this.row([t('res.all', num(files.length))], () => {
        this.drawFiles(true);
        this.mark(this.rows.indexOf(under) + FEW + 1, true);
      });
      rest.el.classList.add('f', 'all');
      fold.rows.push(rest);
    }
    fold.els = fold.rows.map((r) => r.el);
    if (wrong) {
      const note = el('li', 'f note', wrong);
      note.setAttribute('role', 'status');
      fold.els.unshift(note);
    }
    under.el.after(...fold.els);
    this.rows.splice(this.rows.indexOf(under) + 1, 0, ...fold.rows);
    under.el.querySelector('.more')?.setAttribute('aria-expanded', 'true');
    fold.els[Math.min(FEW, fold.els.length - 1)]?.scrollIntoView({ block: 'nearest' });
    under.el.scrollIntoView({ block: 'nearest' });
  }

  private takeOut(): void {
    const { fold } = this;
    if (!fold) return;
    for (const e of fold.els) e.remove();
    this.rows = this.rows.filter((r) => !fold.rows.includes(r));
  }

  /** Closes the list under a title. */
  private refold(): void {
    this.takeOut();
    this.fold?.under.el.querySelector('.more')?.setAttribute('aria-expanded', 'false');
    this.fold = null;
  }

  private async pick(hint: MediaHint, name: string, id?: number): Promise<void> {
    const mine = ++this.asked;
    this.busy(true, true);
    const wrong = await this.on.pick(hint, name, id).catch(() => t('res.loadFail'));
    const { fold } = this;
    if (!wrong && id && fold)
      this.on.last.picked = {
        id,
        q: this.input.value,
        titles: this.titles,
        season: this.season,
        counts: this.counts,
        at: this.rows.indexOf(fold.under),
        files: fold.files,
        whole: fold.whole,
      };
    // The box is gone with the overlay when the subtitle went on.
    if (mine !== this.asked) return;
    this.busy(false);
    // The others are still there to be tried.
    if (wrong && id) this.drawFiles(true, wrong);
    else if (wrong) this.tell(wrong);
    else this.close();
  }

  private row(kids: (Node | string)[], run: () => void): Row {
    const li = el('li', '', ...kids);
    li.setAttribute('role', 'option');
    li.onclick = run;
    li.onpointermove = () => this.mark(this.rows.findIndex((r) => r.el === li));
    return { run, el: li };
  }

  private list(rows: Row[], ...before: Node[]): void {
    this.rows = rows;
    this.fold = null;
    this.moved = false;
    this.input.setAttribute('aria-expanded', String(rows.length > 0));
    if (!rows.length) {
      this.under.replaceChildren(...before);
      return;
    }
    const ul = el('ul', '', ...rows.map((r) => r.el));
    ul.setAttribute('role', 'listbox');
    this.under.replaceChildren(...before, ul);
    this.under.scrollTop = 0;
    this.mark(0);
  }

  private mark(i: number, seen = false): void {
    if (i < 0) return;
    this.active = i;
    this.rows.forEach((r, k) => {
      r.el.setAttribute('aria-selected', String(k === i));
    });
    if (seen) this.rows[i]?.el.scrollIntoView({ block: 'nearest' });
  }

  private tell(text: string): void {
    const p = el('p', '', text);
    p.setAttribute('role', 'status');
    this.list([], p);
  }

  /** `row`: it is the marked one that is waited for. */
  private busy(on: boolean, row = false): void {
    this.spin.hidden = !on;
    this.rows.forEach((r, i) => {
      r.el.setAttribute('aria-busy', String(on && row && i === this.active));
    });
  }
}

/** What it was made from and its full name, or that alone where it does not tell. */
function named(release: string): HTMLDivElement {
  const version = versionOf(release);
  return version ? words(version, release) : words(release);
}

function words(name: string, small = ''): HTMLDivElement {
  const b = el('b', '', name);
  b.dir = 'auto';
  return el('div', '', b, ...(small ? [el('small', '', small)] : []));
}

/** Drawn, as a page may allow no pictures but its own. */
function paint(c: HTMLCanvasElement, p: ImageBitmap): void {
  c.width = p.width;
  c.height = p.height;
  c.getContext('2d')?.drawImage(p, 0, 0);
}
