/**
 * The search on the video: a field in the menu's place with the titles under it. A film's
 * subtitle goes on at once; a show asks for its episode first. It lives in the overlay's
 * closed shadow root and asks the background script for everything, as a page may forbid both
 * the requests and the pictures.
 */
import type { MediaHint } from '@subtitledb/core';
import { languageLabel, num, t } from './i18n.js';
import { fullName } from './offers.js';
import { COMMON } from './shared.js';
import type { Episode, Season, Suggestion } from './titles.js';

export interface SearchActions {
  /** The page's own name for the video, to begin with. */
  guess(): string;
  suggest(q: string): Promise<Suggestion[]>;
  seasons(imdb: string): Promise<Season[]>;
  poster(path: string): Promise<ImageBitmap | null>;
  /** Puts the subtitle on. What to say when it could not, or null. */
  pick(hint: MediaHint, name: string): Promise<string | null>;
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
.find .n{min-width:24px;text-align:center;color:rgba(235,235,245,.6);font-variant-numeric:tabular-nums}
.find .chips{display:flex;gap:6px;overflow-x:auto;padding:8px 2px 2px;scrollbar-width:none}
.find .chips button{flex:none;padding:4px 11px;border-radius:999px;background:rgba(255,255,255,.1);
  font-weight:600;font-size:12.5px}
.find .chips button:hover{background:rgba(255,255,255,.18)}
.find .chips button[aria-checked=true]{background:#fff;color:#000}
.find button:focus-visible{outline:2px solid #0a84ff;outline-offset:1px}
.find p{margin:0;padding:10px 8px 6px;color:rgba(235,235,245,.6)}
@media (prefers-reduced-motion:reduce){.find{animation:none}}
`;

/** After the last letter, in ms. */
const TYPED_MS = 160;

type Row = { run: () => void; el: HTMLLIElement };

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

  constructor(
    private readonly on: SearchActions,
    faces: { back: SVGSVGElement; language: SVGSVGElement },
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
   * of a show, or with a few titles to choose from.
   */
  start(show?: { imdb: string; name: string } | null, titles: Suggestion[] = []): void {
    this.el.hidden = false;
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
      if (got.length) this.drawTitles();
      else this.tell(t('res.noTitle'));
    } catch {
      if (mine === this.asked) this.tell(t('res.down'));
    }
    if (mine === this.asked) this.busy(false);
  }

  private drawTitles(): void {
    this.list(
      this.titles.map((s) => {
        const picture = el('canvas');
        const { poster } = s;
        if (poster) void this.on.poster(poster).then((p) => p && paint(picture, p));
        return this.row([picture, words(s.name, about(s))], () => {
          const hint = hintOf(s);
          const named = s.series && s.name !== s.series.name;
          if (hint) void this.pick(hint, named ? `${s.series?.name} · ${s.name}` : fullName(s));
          else void this.episodes(s);
        });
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
    const row = (e: Episode) =>
      this.row(
        [el('span', 'n', num(e.episode)), words(e.name || t('eps.episode', num(e.episode)))],
        () => {
          const hint = { seriesImdbId: s.imdb, season: now.season, episode: e.episode };
          void this.pick(hint, `${s.name} · ${t('hero.episode', now.season, e.episode)}`);
        },
      );
    this.list(now.episodes.map(row), chips);
    chips
      .querySelector('[aria-checked=true]')
      ?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }

  private async pick(hint: MediaHint, name: string): Promise<void> {
    const mine = ++this.asked;
    this.busy(true, true);
    const wrong = await this.on.pick(hint, name).catch(() => t('res.loadFail'));
    // The box is gone with the overlay when the subtitle went on.
    if (mine !== this.asked) return;
    this.busy(false);
    if (wrong) this.tell(wrong);
    else this.close();
  }

  private row(kids: Node[], run: () => void): Row {
    const li = el('li', '', ...kids);
    li.setAttribute('role', 'option');
    li.onclick = run;
    li.onpointermove = () => this.mark(this.rows.findIndex((r) => r.el === li));
    return { run, el: li };
  }

  private list(rows: Row[], ...before: Node[]): void {
    this.rows = rows;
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
