/**
 * Draws subtitles over a video without touching the player.
 *
 * An overlay rather than a text track, because the players of the large paid services hide
 * every track they did not add themselves. The overlay
 * is a fixed box laid over the video's rectangle, moved inside the fullscreen element
 * when the page goes fullscreen so it stays in the top layer. When the <video> itself
 * is the fullscreen element nothing can sit over it, so the same cues go on a native
 * text track for exactly that time.
 *
 * At the left edge of the player is one small label, seen while the pointer moves: what is going
 * on, in a word or two. Pointed at, it opens the one menu there is, with a word on every button:
 * what can be started, what runs, or what can be done with the subtitle that is on. A title can
 * be searched for with or without one: searchbox.ts then takes the menu's place, and looks alike.
 *
 * A second subtitle, in another language, is drawn as a block of its own under or over
 * the first, or at the top of the video.
 */
import type { Cue } from '@subtitledb/core';
import { cueLines, cuesAt, formatOffset, repeatFrom, stacked } from './cues.js';
import { glide } from './glide.js';
import { withoutHearingImpaired } from './hi.js';
import { isRtl, languageLabel, t } from './i18n.js';
import { HOST } from './keys.js';
import { type Lift, Lifted } from './lift.js';
import { asLong, lengthOf } from './live.js';
import { logo } from './logo.js';
import { Look } from './look.js';
import { sameLanguage } from './mt-files.js';
import { marks, type Near, ProgressView, progressOf, RUN_CSS, RunView } from './progress.js';
import { Roll } from './roll.js';
import { hintOf, SEARCH_CSS, type SearchActions, SearchBox } from './searchbox.js';
import {
  type AiStatus,
  COMMON,
  DEFAULT_STYLE,
  type Dual,
  type Edge,
  type Font,
  type Style,
  secondColor,
  type Translation,
} from './shared.js';
import { hangs, type Spot, spotAt } from './spot-at.js';
import { asksAbout, labelFor, offersAi, showOnly } from './steps.js';
import type { Suggestion } from './titles.js';

/** How wide the menu is. */
const MENU = 216;

const CSS = `
:host{all:initial}
[hidden]{display:none!important}
.wrap{position:absolute;left:0;right:0;display:flex;flex-direction:column;align-items:center;
  gap:.2em;padding:0 5%;pointer-events:none;line-height:1.25}
.sub{display:flex;flex-direction:column;align-items:center;gap:.06em;max-width:100%}
.sub.blur{filter:blur(.3em)}
.line{padding:.04em .34em;border-radius:.14em;text-align:center;white-space:pre-wrap;
  -webkit-box-decoration-break:clone;box-decoration-break:clone;
  pointer-events:auto;cursor:grab;user-select:none;-webkit-user-select:none;touch-action:none}
.line:active{cursor:grabbing}
.sub.roll{align-items:flex-start;width:21em}
.sub.roll .line{white-space:pre;text-align:start}
.pic{position:absolute;inset:0;overflow:hidden}
.bar{position:absolute;display:flex;flex-direction:column;align-items:flex-start;gap:4px;color:#fff;
  font:500 12px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,sans-serif;
  opacity:0;pointer-events:none;transition:opacity 1.5s ease;white-space:nowrap;
  font-variant-numeric:tabular-nums;box-sizing:border-box;
  --dim:rgba(235,235,245,.6);--line:rgba(255,255,255,.14);--mark:rgba(255,255,255,.85);--tint:#0a84ff}
.bar.on{opacity:1;pointer-events:auto;transition-duration:.15s}
.bar button{all:unset;box-sizing:border-box;cursor:pointer;color:inherit}
.bar button:focus-visible{outline:2px solid #0a84ff;outline-offset:1px}
.bar svg{flex:none;width:15px;height:15px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;
  stroke-linejoin:round}
.bar .head{display:flex;max-width:100%;flex:none;user-select:none;-webkit-user-select:none;border-radius:8px;background:rgba(28,28,30,.8)}
.bar.open .head,.bar .head:hover{background:rgba(28,28,30,.92)}
.bar .chip{display:flex;align-items:center;gap:6px;height:24px;min-width:0;padding-inline:9px 3px;
  cursor:grab;touch-action:none}
.bar.press .chip{cursor:pointer}
.bar.drag .chip{cursor:grabbing}
.bar .head .x{display:flex;align-items:center;justify-content:center;flex:none;width:24px;height:24px;border-radius:8px;
  color:var(--dim)}
.bar .head .x:hover{background:rgba(255,255,255,.16);color:#fff}
.bar .head .x svg{width:11px;height:11px;stroke-width:2.4}
.bar .chip span:last-child{overflow:hidden;text-overflow:ellipsis;line-height:1.4}
.bar .spin{flex:none;width:14px;height:14px;box-sizing:border-box;border-radius:50%;
  border:2px solid rgba(255,255,255,.3);border-top-color:#64b5ff;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.bar .menu{width:${MENU}px;max-width:100%;padding:4px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:rgba(255,255,255,.35) transparent}
.bar .menu button.row{display:flex;align-items:center;gap:9px;width:100%;height:30px;padding:0 8px;border-radius:7px}
.bar .menu button:hover{background:rgba(255,255,255,.13)}
.bar .menu button:active{background:rgba(255,255,255,.22)}
.bar .row span{overflow:hidden;text-overflow:ellipsis;line-height:1.4}
.bar .pair{display:flex;align-items:center;height:30px;padding-inline-start:8px}
.bar .pair>span{flex:1;overflow:hidden;text-overflow:ellipsis;line-height:1.4;color:rgba(235,235,245,.6)}
.bar .pair button{display:inline-flex;align-items:center;justify-content:center;width:28px;height:26px;border-radius:7px}
.bar .pair select{all:unset;box-sizing:border-box;field-sizing:content;flex:none;max-width:118px;height:24px;margin-inline-end:4px;padding:0 8px;border-radius:7px;
  background:rgba(255,255,255,.12);line-height:24px;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.bar .pair select:hover{background:rgba(255,255,255,.2)}
.bar .pair select:focus-visible{outline:2px solid #0a84ff}
.bar .pair option{color:#fff;background:#2c2c2e}
.bar .menu:not([data-page=look])>.look,.bar .menu:not([data-page=trans])>.trans,
.bar .menu[data-page=look]>:not(.look),.bar .menu[data-page=trans]>:not(.trans){display:none!important}
.bar .trans .pair>span{color:inherit}
.bar .trans p{margin:0;padding:4px 8px 6px;line-height:1.4;overflow:hidden;text-overflow:ellipsis}
.bar .trans p small{display:block;overflow:hidden;text-overflow:ellipsis;font-size:12px;color:var(--dim)}
.bar .look .pair button{width:24px;font-size:15px}
.bar .look output{min-width:42px}
.bar .look .pair>span{color:inherit}
.bar .site{all:unset;display:flex;align-items:center;justify-content:center;gap:8px;padding:9px 8px 6px;border-radius:7px;
  color:var(--dim);font-size:12px;cursor:pointer}
.bar .site:hover{color:#fff}
.bar .site:focus-visible{outline:2px solid #0a84ff;outline-offset:-2px}
.bar .site svg{width:38px;height:16px;flex:none;fill:initial;stroke:none}
.bar .row small{margin-inline-start:auto;padding-inline-start:12px;font:inherit;line-height:1.5;color:var(--dim);
  max-width:96px;overflow:hidden;text-overflow:ellipsis}
.bar .into{position:relative;border-radius:7px}
.bar .into .x{position:absolute;top:2px;inset-inline-end:3px;width:26px;height:26px;display:flex;align-items:center;
  justify-content:center;border-radius:6px;color:#ff8a80}
.bar .into .x[hidden]{display:none}
.bar .into .x svg{width:13px;height:13px;stroke-width:2.4}
.bar .menu .into .x:hover{background:rgba(255,69,58,.35);color:#fff}
.bar .into.on>.row{background:rgba(255,69,58,.16);padding-inline-end:34px}
.bar .menu .into.on>button.row:not(:disabled):hover{background:rgba(255,69,58,.24)}
.bar .into.on>.row small{color:#ffb4ae}
.bar .trans .on select{background:rgba(255,69,58,.28)}
.bar .trans .on select:hover{background:rgba(255,69,58,.38)}
.bar .menu .trans button.stop{background:rgba(255,69,58,.16);color:#ff8a80}
.bar .menu .trans button.stop:hover{background:rgba(255,69,58,.28);color:#fff}
.bar output{min-width:50px;text-align:center}
.bar .found,.bar .none{display:flex;flex:none;color:#30d158}
.bar .none{color:#ff453a}
.bar .found[hidden],.bar .none[hidden]{display:none}
.bar .found svg,.bar .none svg{stroke-width:2.6}
.bar .found.end{margin-inline-start:auto}
.bar .menu button.row:disabled{color:rgba(235,235,245,.42);background:none;cursor:default}
.bar .row .spin{width:15px;height:15px}
.bar .row.busy svg{display:none}
.bar .now{margin:1px 4px 5px;border-radius:8px;background:rgba(255,255,255,.08);overflow:hidden}
.bar .now .two{display:flex;border-top:1px solid rgba(255,255,255,.08)}
.bar .now button.row{border-radius:0;flex:1;width:auto;min-width:0;justify-content:center;gap:6px}
.bar .now .run{padding:8px 10px 9px}
.bar .prog:not([hidden]){padding:8px 10px 10px}
.bar .part:not(.look,.trans)~.part::before{content:"";display:block;height:1px;margin:4px 8px;background:rgba(255,255,255,.12)}
.bar .bare .needs,.bar .part:not(:has(>:not([hidden]))),.bar .bare .part:not(:has(>:not([hidden],.needs))){display:none!important}
@media (prefers-reduced-motion:reduce){.bar{transition:none}}
${RUN_CSS}
${SEARCH_CSS}`;

/** The label fades this long after the pointer last moved over the video, also while something runs. */
const BAR_IDLE_MS = 2500;
/** And this long after the pointer leaves the video. */
const BAR_LEAVE_MS = 600;
/** The menu closes this long after the pointer leaves it: it may cut a corner. */
const MENU_LEAVE_MS = 300;
/** Characters in a line of a broadcast, as on television. */
const ROLL_CHARS = 38;
/** A page of the menu may be so short that the pointer is no longer over it. */
const PAGE_LEAVE_MS = 5000;
/** So long it can be read how something goes, with the mouse on it and still. */
const READ_MS = 8000;
/** From the player's edge to the label, in px, and the label's own height. */
const EDGE = 8;
const LABEL = 24;
/** A press that moves less than this is one, and does not move the label. */
const DRAG = 4;

/** Where the label was dragged to. For the next video of the page too, until that is loaded anew. */
let spot: Spot = { x: 0, y: 0 };
/** And the lines, with those at the top of the video apart. */
const lifts: { wrap: Lift; top: Lift } = { wrap: { x: 0, y: 0 }, top: { x: 0, y: 0 } };
/** How long what a run came to stays up by itself. */
const SAY_MS = 5000;

/** The name of the button for auto sync, which has a tick once it is done. */
export const syncName = (done: boolean) =>
  done ? `${t('sync.auto')}: ${t('sync.moved')}` : t('sync.auto');

export const FAMILY: Record<Font, string> = {
  system:
    '-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,"Helvetica Neue",Arial,system-ui,sans-serif',
  serif: '"New York",ui-serif,Georgia,"Times New Roman",serif',
  rounded: 'ui-rounded,"SF Pro Rounded","Arial Rounded MT Bold",Nunito,system-ui,sans-serif',
  mono: 'ui-monospace,"SF Mono",Menlo,Consolas,monospace',
};

/** The text edge as a text-shadow, in em so it scales with the text. */
export function edgeShadow(edge: Edge): string {
  const k = 'rgba(0,0,0,.92)';
  switch (edge) {
    case 'outline':
      return [
        [-1, -1],
        [0, -1],
        [1, -1],
        [-1, 0],
        [1, 0],
        [-1, 1],
        [0, 1],
        [1, 1],
      ]
        .map(([x, y]) => `${(x as number) * 0.045}em ${(y as number) * 0.045}em 0 ${k}`)
        .join(',');
    case 'shadow':
      return `0 0 .1em ${k},0 .04em .14em ${k}`;
    case 'raised':
      return `.05em .05em 0 ${k},.07em .07em .04em rgba(0,0,0,.5)`;
    case 'depressed':
      return `-.04em -.04em 0 ${k},.03em .03em 0 rgba(255,255,255,.35)`;
    default:
      return 'none';
  }
}

function rgba(hex: string, a: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/** The player under it must not take these as a pause or fullscreen. */
function quiet(e: HTMLElement): void {
  for (const ev of ['pointerdown', 'mousedown', 'dblclick'] as const)
    e.addEventListener(ev, (x) => x.stopPropagation());
}

export interface OverlayOptions {
  style: Style;
  offsetMs?: number;
  hidden?: boolean;
  language?: string;
  removeHi?: boolean;
  /** Whether there is a bar. */
  bar: boolean;
  dual: Dual;
  /** The language that subtitles are looked for in. */
  wanted: string;
  /** What the bar's buttons do; the content script owns the state. */
  actions: {
    shift(deltaMs: number): void;
    size(delta: number): void;
    hide(): void;
    remove(): void;
    swap(): void;
    hideSecond(): void;
    identify(): void;
    /** The viewer was asked whether it is this one, and it is. */
    take(s: Suggestion): void;
    transcribe(): void;
    sync(): void;
    /** Ends what runs, and takes off what it wrote. */
    stop(): void;
    /** Shows the lines in another language, or as they were. */
    translate(to: string): void;
    original(): void;
    /** There is a subtitle in that language: whether to use it. */
    answer(use: boolean | null): void;
    /** Something may be translated into this language soon. */
    translator(to: string): void;
    /** The menu is open: something may be started from it. */
    open(): void;
    /** No more bar on this video, and no subtitle. */
    close(): void;
    search: SearchActions;
    /** Left out on a site whose player breaks when it is seeked from outside. */
    restyle(next: Partial<Style>): void;
    /** A second subtitle in this language, or none any more. */
    second(code: string): void;
    /** Subtitles are wanted in this language from now on. */
    language(code: string): void;
    repeat?: () => void;
  };
}

type IconName =
  | 'lang'
  | 'trans'
  | 'look'
  | 'none'
  | 'found'
  | 'earlier'
  | 'later'
  | 'hide'
  | 'show'
  | 'remove'
  | 'close'
  | 'swap'
  | 'repeat'
  | 'sound'
  | 'write'
  | 'sync'
  | 'search'
  | 'back'
  | 'more'
  | 'less'
  | 'stop';

/** Icon paths; built with createElementNS, as pages with Trusted Types refuse innerHTML. */
const ICON: Record<IconName, string[]> = {
  found: ['M4 10.5 8.2 15 16 5.5'],
  repeat: ['M4 10a6 6 0 1 0 2-4.5L4 7.3', 'M4 3.5v3.8h3.8'],
  none: ['M5 5l10 10M15 5 5 15'],
  lang: [
    'M10 17.2a7.2 7.2 0 1 0 0-14.4 7.2 7.2 0 0 0 0 14.4Z',
    'M3 10h14M10 2.8c2.2 2 3.2 4.4 3.2 7.2s-1 5.2-3.2 7.2c-2.2-2-3.2-4.4-3.2-7.2s1-5.2 3.2-7.2Z',
  ],
  trans: [
    'M2.5 5h8.5M6.750 3v2M9.5 5c-.6 3.2-3 5.7-6.2 7M4.7 8c.8 1.9 2.2 3.2 4 4',
    'M9.8 17l3.7-8.7L17.2 17M11.2 14h4.6',
  ],
  look: [
    'M10 2.8a7.2 7.2 0 1 0 0 14.4c1.4 0 1.8-.9 1.4-1.8-.5-1.2.3-2.2 1.6-2.2h1.6a2.6 2.6 0 0 0 2.6-2.6c0-4.4-3.2-7.8-7.2-7.8Z',
    'M6.3 11h.01M7 7.3h.01M10.3 5.9h.01M13.6 7.6h.01',
  ],
  swap: ['M6.5 16V4M3 7.5 6.5 4 10 7.5', 'M13.5 4v12M10 12.5l3.5 3.5 3.5-3.5'],
  earlier: ['M8 5 3 10l5 5M3 10h11'],
  later: ['M12 5l5 5-5 5M17 10H6'],
  hide: ['M2 10s3-6 8-6 8 6 8 6-3 6-8 6-8-6-8-6Z', 'M12.5 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z'],
  show: [
    'M3 3l14 14',
    'M8.5 4.2A8 8 0 0 1 10 4c5 0 8 6 8 6a14 14 0 0 1-2.6 3.3',
    'M5.6 6.1C3.4 7.6 2 10 2 10s3 6 8 6a7.6 7.6 0 0 0 3.6-.9',
  ],
  remove: ['M4 6h12M8 6V4h4v2M5.5 6l.8 10.5h7.4L14.5 6'],
  close: ['M5 5l10 10M15 5 5 15'],
  sound: ['M3 8.5v3M6.5 6v8M10 3.5v13M13.5 6v8M17 8.5v3'],
  write: ['M3 5h14v10H3zM6 11.5h3M11 11.5h3M6 8.5h8'],
  search: ['M14 8.5a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0Z', 'M12.6 12.6 17 17'],
  back: ['M12.5 4 6.5 10l6 6'],
  more: ['M5 8l5 5 5-5'],
  less: ['M5 12l5-5 5 5'],
  stop: ['M5.5 5.5h9v9h-9z'],
  sync: [
    'M4 9a6 6 0 0 1 10.5-3L16 7.5M16 4v3.5h-3.5',
    'M16 11a6 6 0 0 1-10.5 3L4 12.5M4 16v-3.5h3.5',
  ],
};

const SVG = 'http://www.w3.org/2000/svg';

function icon(paths: string[]): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(SVG, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

function part(): HTMLDivElement {
  const el = document.createElement('div');
  el.className = 'part';
  return el;
}

/** Our logo and our address, at the end of the menu. */
function site(): HTMLAnchorElement {
  const a = document.createElement('a');
  a.className = 'site';
  a.href = 'https://thesubtitledb.org';
  a.target = '_blank';
  a.rel = 'noopener';
  a.append(logo(), 'thesubtitledb.org');
  return a;
}

/** Text that is not there takes no room. */
function write(el: HTMLElement, text: string): void {
  el.hidden = !text;
  if (el.textContent !== text) el.textContent = text;
}

/**
 * The player around the picture: it may be wider, with black at both sides, and there the label
 * is in nobody's way. Its background tells it from a page that has the video in its middle.
 */
export function playerRect(video: Element, r: DOMRect): DOMRect {
  let best = r;
  let e: Element | null = video;
  for (let i = 0; i < 8 && e; i++) {
    e = e.parentElement ?? ((e.getRootNode() as ShadowRoot).host as Element | undefined) ?? null;
    if (!e || e === document.body) break;
    const p = e.getBoundingClientRect();
    const high = Math.abs(p.top - r.top) <= 2 && Math.abs(p.bottom - r.bottom) <= 2;
    const middle = Math.abs(r.left - p.left - (p.right - r.right)) <= 4;
    if (!high || !middle || p.width <= best.width || p.left < 0) continue;
    if (!/^(transparent|rgba\(.*, 0\))$/.test(getComputedStyle(e).backgroundColor)) best = p;
  }
  return best;
}

/** One subtitle's lines. */
interface Block {
  el: HTMLDivElement;
  /** What is drawn, so a frame with nothing new does nothing. Null to draw again. */
  shown: string | null;
  /** Its line is over, but it keeps its place while the other's is still up. */
  held: boolean;
}

function block(): Block {
  const el = document.createElement('div');
  el.className = 'sub';
  el.hidden = true;
  return { el, shown: null, held: false };
}

/** "A" with a small minus or plus. */
const options = (of: Array<[string, string]>) =>
  of.map(([value, text]) => {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = text;
    return o;
  });

function letter(sign: string): HTMLSpanElement {
  const s = document.createElement('span');
  const small = document.createElement('small');
  small.textContent = sign;
  s.append('A', small);
  return s;
}

export class Overlay {
  readonly host: HTMLElement;
  private readonly wrap: HTMLDivElement;
  private readonly top: HTMLDivElement;
  private readonly lifted: Lifted[];
  private readonly first = block();
  private readonly second = block();
  private cues2: Cue[] = [];
  private offset2 = 0;
  private hidden2 = false;
  private dual: Dual;
  private pointer: { x: number; y: number } | null = null;
  /** The menu's buttons for the second subtitle. */
  private readonly extra: HTMLElement[] = [];
  /** The language of the second subtitle. */
  private readonly lang2: HTMLSelectElement;
  private readonly pairRow: HTMLElement;
  private readonly hide2Btn: HTMLButtonElement;
  /** The label and its menu. */
  private readonly bar = document.createElement('div');
  private readonly chip = document.createElement('button');
  private readonly head = document.createElement('div');
  /** Where in the label it is held while it is dragged. */
  private held: { x: number; y: number; moved: boolean } | null = null;
  /** The place that the lines were last put in. */
  private lay = '';
  private readonly spin = document.createElement('span');
  private readonly lang = document.createElement('small');
  private readonly look: Look;
  private readonly lookEl = part();
  /** Into which language, and what there is in it already. */
  private readonly trans = part();
  private readonly toLang: HTMLSelectElement;
  private readonly stopTr: HTMLButtonElement;
  /** The language of the translation, beside its name in the menu. */
  private readonly into = document.createElement('small');
  private readonly choose = part();
  private readonly either = part();
  private readonly there = document.createElement('p');
  private readonly transBtn: HTMLButtonElement;
  private readonly transRow = document.createElement('div');
  /** Ends the translation from the menu's first page. */
  private readonly endTr: HTMLButtonElement;
  private translation: Translation | null = null;
  private asking = false;
  private missed = '';
  private readonly check = document.createElement('span');
  private readonly cross = document.createElement('span');
  private readonly label = document.createElement('span');
  private readonly menu = document.createElement('div');
  private menuOpen = false;
  private folding: ReturnType<typeof setTimeout> | undefined;
  private readonly readout: HTMLOutputElement;
  private readonly hideBtn: HTMLButtonElement;
  /** What the menu has: what runs, a subtitle's own, and what can be started. */
  private readonly run = part();
  private readonly runView = new RunView();
  /** Turns in the button that was pressed, as the one in the label does. */
  private readonly turning = document.createElement('span');
  private readonly identifyBtn: HTMLButtonElement;
  private readonly writeBtn: HTMLButtonElement;
  /** How far a run is, when that is asked for. It stays open from one run to the next. */
  private readonly progress = new ProgressView();
  private readonly moreBtn: HTMLButtonElement;
  private more = false;
  private newsUntil = 0;
  /** The title that was picked in the search. */
  private told = '';
  private readonly search: SearchBox;
  private readonly root: ShadowRoot;
  private readonly syncBtn: HTMLButtonElement;
  private readonly syncTick = document.createElement('span');
  private synced = false;
  private readonly opened: () => void;
  private barOn: boolean;
  private status: AiStatus = { phase: 'idle' };
  /** Its sound can be listened to. */
  private can = false;
  /** It is a broadcast: no file is known for it, nor when its first line comes. */
  private live = false;
  private raf = 0;
  private placed = '';
  private track: TextTrack | null = null;
  private trackBuilt = false;
  private barUntil = 0;
  /** The picture and what the player has beside it. */
  private player: DOMRect | null = null;
  /** The video that the subtitle is on, and the page it started on. */
  private film = { src: '', duration: 0, page: '' };
  private style: Style;
  private offsetMs: number;
  private autoMs = 0;
  private hidden: boolean;
  private removeHi: boolean;
  language: string;

  constructor(
    readonly video: HTMLVideoElement,
    public cues: Cue[],
    o: OverlayOptions,
  ) {
    this.style = o.style;
    this.dual = o.dual;
    this.offsetMs = o.offsetMs ?? 0;
    this.hidden = o.hidden ?? false;
    this.removeHi = o.removeHi ?? false;
    this.barOn = o.bar;
    this.language = o.language ?? '';
    this.host = document.createElement(HOST);
    const root = this.host.attachShadow({ mode: 'closed' });
    this.root = root;
    const sheet = document.createElement('style');
    sheet.textContent = CSS;
    this.wrap = document.createElement('div');
    this.wrap.className = 'wrap';
    this.top = document.createElement('div');
    this.top.className = 'wrap';
    const pic = document.createElement('div');
    pic.className = 'pic';
    pic.append(this.top, this.wrap);
    this.lifted = [
      new Lifted(this.wrap, lifts.wrap, this.host),
      new Lifted(this.top, lifts.top, this.host),
    ];
    for (const e of [this.wrap, this.top]) quiet(e);
    root.append(sheet, pic);
    this.arrange();
    const a = o.actions;
    const { bar, chip, menu } = this;
    bar.className = 'bar';
    if (isRtl()) bar.dir = 'rtl';
    const btn = (label: string, face: Node, fn: () => void) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.title = label;
      b.setAttribute('aria-label', label);
      b.append(face);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        fn();
      });
      return b;
    };
    /** A row of the menu. `stays`: it may be pressed again, and the menu stays open. */
    const row = (label: string, face: IconName, fn: () => void, stays = false) => {
      const b = btn(label, icon(ICON[face]), () => {
        if (!stays) this.fold();
        fn();
      });
      const s = document.createElement('span');
      s.textContent = label;
      b.className = 'row';
      b.append(s);
      return b;
    };
    /** Less and more of something, with its name before them. */
    const pair = (label: string, ...kids: Node[]) => {
      const e = document.createElement('div');
      e.className = 'pair';
      const s = document.createElement('span');
      s.textContent = label;
      e.append(s, ...kids);
      return e;
    };
    /** Its list lies over the page, where the mouse is beside the menu. */
    const choice = (label: string, of: Array<[string, string]>, fn: (v: string) => void) => {
      const s = document.createElement('select');
      s.setAttribute('aria-label', label);
      s.append(...options(of));
      s.addEventListener('change', () => {
        s.blur();
        fn(s.value);
      });
      s.addEventListener('blur', () => {
        if (!this.bar.matches(':hover')) this.fold();
      });
      s.addEventListener('keydown', (e) => e.stopPropagation());
      return s;
    };

    chip.type = 'button';
    chip.className = 'chip';
    chip.setAttribute('aria-expanded', 'false');
    this.label.setAttribute('aria-live', 'polite');
    this.spin.className = 'spin';
    this.cross.className = 'none';
    this.cross.append(icon(ICON.none));
    this.check.className = 'found';
    this.check.append(icon(ICON.found));
    chip.append(this.spin, this.check, this.cross, this.label);
    // A finger has no way to point: it opens and closes the menu by a press.
    chip.addEventListener('pointerenter', (e) => e.pointerType !== 'touch' && this.unfold());
    this.drags();
    let answered = false;
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      // It was dragged, and let go.
      if (this.held?.moved) return;
      const offers = this.bar.classList.contains('asks') ? asksAbout(this.status) : [];
      const [one, more] = offers;
      const said =
        Boolean(one) ||
        !this.cross.hidden ||
        (!this.check.hidden && Boolean(showOnly(this.status)));
      // Twice, and it is the search. What was said has had its answer with the first.
      if (e.detail === 2 && !answered) {
        this.fold();
        this.search.start();
        return;
      }
      answered = said;
      if (said) {
        this.fold();
        // What is said of the second subtitle, or of a translation, is for the menu.
        if (this.missed && performance.now() < this.newsUntil) this.unfold();
        else if (one && !more && hintOf(one)) a.take(one);
        else if (one) this.search.start(more ? null : one, more ? offers : []);
        else if (offersAi(this.status)) a.transcribe();
        else this.search.start(showOnly(this.status));
      } else if (this.menuOpen && (e as PointerEvent).pointerType !== 'mouse') this.fold();
      else this.unfold();
    });
    bar.addEventListener('pointerenter', () => clearTimeout(this.folding));
    bar.addEventListener('pointerleave', () => {
      clearTimeout(this.folding);
      if (this.root.activeElement instanceof HTMLSelectElement) return;
      const turned = performance.now() - this.turnedAt < MENU_LEAVE_MS;
      this.folding = setTimeout(() => this.fold(), turned ? PAGE_LEAVE_MS : MENU_LEAVE_MS);
    });
    menu.className = 'menu panel';
    menu.setAttribute('role', 'toolbar');
    menu.setAttribute('aria-label', t('bar.label'));

    this.moreBtn = row(
      t('bar.details'),
      'more',
      () => {
        this.more = !this.more;
        // They may be under the edge of the menu on a small player.
        requestAnimationFrame(() => {
          const { menu, moreBtn } = this;
          if (this.more) menu.scrollTop += moreBtn.offsetTop - menu.scrollTop - 8;
        });
        this.syncBar();
      },
      true,
    );
    // Under the button that was pressed, whichever that is.
    this.run.className = 'now';
    this.turning.className = 'spin';
    const two = document.createElement('div');
    two.className = 'two';
    two.append(
      row(t('ai.stop'), 'stop', () => a.stop()),
      this.moreBtn,
    );
    this.run.append(this.runView.el, two, this.progress.el);

    this.readout = document.createElement('output');
    this.readout.dir = 'ltr';
    this.hideBtn = row(t('bar.hide'), 'hide', () => a.hide(), true);
    this.hide2Btn = row(t('dual.hide'), 'hide', () => a.hideSecond(), true);
    this.extra.push(
      row(t('bar.swap'), 'swap', () => a.swap(), true),
      this.hide2Btn,
    );
    this.lang2 = choice(t('dual.add'), [], (code) => a.second(code));
    this.pairRow = pair(t('dual.add'), this.lang2);
    if (a.repeat) this.extra.push(row(t('bar.repeat'), 'repeat', a.repeat, true));
    this.syncBtn = row(t('sync.auto'), 'sync', () => a.sync());
    this.syncTick.className = 'found end';
    this.syncTick.append(icon(ICON.found));
    this.syncBtn.append(this.syncTick);

    const sign = (label: string, text: string, fn: () => void) => {
      const s = document.createElement('span');
      s.textContent = text;
      return btn(label, s, fn);
    };
    this.look = new Look({ pair, choice, press: sign }, (next) => a.restyle(next));
    this.look.show(o.style);

    this.lookEl.append(
      row(t('style.open'), 'back', () => this.turnTo(), true),
      ...this.look.rows,
      row(t('style.reset'), 'repeat', () => a.restyle(DEFAULT_STYLE), true),
    );
    this.lookEl.classList.add('look');

    this.toLang = choice(t('tr.to'), [], (code) => (code ? a.translate(code) : a.original()));
    this.stopTr = row(t('ai.stop'), 'none', () => a.original(), true);
    this.stopTr.hidden = true;
    this.stopTr.classList.add('stop');
    this.choose.append(pair(t('tr.to'), this.toLang), this.stopTr);
    const said = (use: boolean) => () => {
      this.turnTo();
      a.answer(use);
    };
    this.either.append(
      this.there,
      row(t('tr.use'), 'found', said(true), true),
      row(t('tr.anyway'), 'trans', said(false), true),
    );
    this.trans.classList.add('trans');
    this.trans.append(
      row(
        t('tr.title'),
        'back',
        () => {
          this.turnTo();
          if (this.translation?.question) a.answer(null);
        },
        true,
      ),
      this.choose,
      this.either,
    );
    this.transBtn = row(
      t('tr.title'),
      'trans',
      () => {
        this.turnTo('trans');
        const n = this.translation;
        // What is likely to be picked is there by then.
        if (n && !n.to) a.translator(n.next);
      },
      true,
    );
    this.transBtn.append(this.into);
    this.endTr = btn(`${t('tr.title')}: ${t('ai.stop')}`, icon(ICON.none), () => a.original());
    this.endTr.className = 'x';
    this.endTr.hidden = true;
    this.transRow.className = 'into';
    this.transRow.append(this.transBtn, this.endTr);

    this.search = new SearchBox(
      a.search,
      {
        back: icon(ICON.back),
        language: icon(ICON.lang),
        more: icon(ICON.more),
        on: icon(ICON.found),
      },
      () => this.peek(BAR_IDLE_MS),
      (code) => a.language(code),
    );
    const find = row(t('search.go'), 'search', () => this.search.start());
    find.append(this.lang);
    this.setLanguage(o.wanted);
    if (isRtl()) this.search.el.dir = 'rtl';
    this.identifyBtn = row(t('find.sound'), 'sound', () => a.identify());
    this.writeBtn = row(t('ai.title'), 'write', () => a.transcribe());
    const timing = pair(
      t('now.sync'),
      btn(t('bar.earlier'), icon(ICON.earlier), () => a.shift(-500)),
      this.readout,
      btn(t('bar.later'), icon(ICON.later), () => a.shift(500)),
    );
    const size = pair(
      t('style.size'),
      btn(t('bar.smaller'), letter('−'), () => a.size(-0.4)),
      btn(t('bar.bigger'), letter('+'), () => a.size(0.4)),
    );
    const part = (...kids: Node[]) => {
      const e = document.createElement('div');
      e.className = 'part';
      e.append(...kids);
      return e;
    };
    /** Only there with a subtitle. */
    const needs = <E extends HTMLElement>(e: E) => {
      e.classList.add('needs');
      return e;
    };
    menu.append(
      this.lookEl,
      this.trans,
      // A subtitle is found, put in time, joined by another language, and made to look right.
      part(find, this.identifyBtn, this.writeBtn),
      part(needs(timing), needs(this.syncBtn)),
      part(this.transRow, needs(this.pairRow), ...this.extra.map(needs)),
      part(
        needs(size),
        row(t('style.open'), 'look', () => this.turnTo('look'), true),
      ),
      part(
        needs(this.hideBtn),
        needs(row(t('bar.remove'), 'remove', () => a.remove())),
        row(t('bar.close'), 'close', () => a.close()),
      ),
      site(),
    );
    menu.hidden = true;
    this.opened = a.open;
    const x = btn(t('bar.close'), icon(ICON.none), () => a.close());
    x.className = 'x';
    this.head.className = 'head';
    this.head.append(chip, x);
    bar.append(this.head, menu);
    quiet(bar);
    quiet(this.search.el);
    root.append(bar, this.search.el);
    glide(bar, '.chip, .trans p', 'span:last-child, small');
    glide(this.search.el, 'li', 'b');
    this.syncBar();
    document.addEventListener('pointermove', this.moved, { capture: true, passive: true });
    document.addEventListener('pointerdown', this.elsewhere, true);
    this.tick();
  }

  /** `auto`: what auto sync has moved the lines by already. */
  setOffset(ms: number, auto = 0): void {
    this.offsetMs = ms;
    this.autoMs = auto;
    this.redraw();
    this.syncBar();
  }

  setStyle(s: Style): void {
    this.style = s;
    this.look.show(s);
    this.redraw();
  }

  setHidden(h: boolean): void {
    this.hidden = h;
    this.redraw();
    this.syncBar();
  }

  setRemoveHi(on: boolean): void {
    this.removeHi = on;
    this.redraw();
  }

  /** Its lines moved, or more of them. */
  setCues(cues: Cue[], language = this.language): void {
    const some = Boolean(this.cues.length) !== Boolean(cues.length);
    this.cues = cues;
    this.language = language;
    if (some) this.syncBar();
    this.redraw();
  }

  setBar(on: boolean): void {
    this.barOn = on;
    this.placed = '';
  }

  /** Keeps the bar up for a moment, to be seen. */
  peek(ms: number): void {
    // Nobody sees it in a tab behind another.
    if (document.hidden) {
      const seen = () => this.peek(ms);
      document.addEventListener('visibilitychange', seen, { once: true });
      return;
    }
    this.barUntil = Math.max(this.barUntil, performance.now() + ms);
  }

  /** The language that is looked for in. It is chosen in the search, and named beside that. */
  setLanguage(code: string): void {
    this.lang.textContent = languageLabel(code);
    this.search.setLanguage(code);
  }

  /** Something is looked up, or what came of it: `null` once it is over. */
  asks(on: boolean, none = ''): void {
    this.asking = on;
    this.missed = none;
    if (this.search.open) this.search.asks(on, none);
    this.told = '';
    this.newsUntil = none ? performance.now() + SAY_MS : 0;
    this.peek(SAY_MS);
    this.syncBar();
  }

  /** Says which title a subtitle is for. */
  tell(name: string): void {
    this.told = name;
    this.asking = false;
    this.missed = '';
    this.newsUntil = performance.now() + SAY_MS;
    this.peek(SAY_MS);
    this.syncBar();
  }

  /** The label is dragged by its words, and its menu comes along. */
  private drags(): void {
    const { chip, head, bar } = this;
    chip.addEventListener('pointerdown', (e) => {
      if (e.button || !e.isPrimary) return;
      const at = head.getBoundingClientRect();
      this.held = { x: e.clientX - at.left, y: e.clientY - at.top, moved: false };
      const from = { x: e.clientX, y: e.clientY };
      const move = (m: PointerEvent) => {
        const { held, player } = this;
        if (!held || !player || m.pointerId !== e.pointerId) return;
        if (!held.moved) {
          if (Math.hypot(m.clientX - from.x, m.clientY - from.y) < DRAG) return;
          held.moved = true;
          bar.classList.add('drag');
        }
        clearTimeout(this.folding);
        const top = this.video.getBoundingClientRect().top;
        spot = spotAt(
          { x: m.clientX - held.x - player.left - EDGE, y: m.clientY - held.y - top - EDGE },
          this.room(),
        );
        this.placed = '';
      };
      const end = (m: PointerEvent) => {
        if (m.pointerId !== e.pointerId) return;
        chip.removeEventListener('pointermove', move);
        chip.removeEventListener('pointerup', end);
        chip.removeEventListener('pointercancel', end);
        bar.classList.remove('drag');
        // The click comes right after.
        setTimeout(() => {
          this.held = null;
        });
      };
      // Also when the pointer is faster than the label, or over a frame.
      chip.setPointerCapture(e.pointerId);
      chip.addEventListener('pointermove', move);
      chip.addEventListener('pointerup', end);
      chip.addEventListener('pointercancel', end);
    });
  }

  /** What is left of the video beside the label. */
  private room() {
    const { height } = this.video.getBoundingClientRect();
    return {
      width: (this.player?.width ?? 0) - this.head.offsetWidth - 2 * EDGE,
      height: height - LABEL - 2 * EDGE,
    };
  }

  private unfold(): void {
    clearTimeout(this.folding);
    if (this.menuOpen) return;
    this.menuOpen = true;
    this.placed = '';
    this.peek(BAR_IDLE_MS);
    if (this.more) this.drawProgress();
    this.opened();
  }

  private fold(): void {
    clearTimeout(this.folding);
    this.menuOpen = false;
  }

  /** A key pressed in our box: whether it is for the search. */
  key(e: KeyboardEvent): boolean {
    if (!this.search.open || !this.search.el.contains(this.root.activeElement)) return false;
    this.search.key(e);
    return true;
  }

  private turnedAt = Number.NEGATIVE_INFINITY;
  private movedAt = Number.NEGATIVE_INFINITY;
  private readonly roll = new Roll();

  /** A page of the menu, or its first. */
  private turnTo(page?: 'look' | 'trans'): void {
    if (page) this.menu.dataset.page = page;
    else delete this.menu.dataset.page;
    this.menu.scrollTop = 0;
    // It goes back to the first page as it closes too, and that is nothing to see.
    if (!this.menuOpen) return;
    this.turnedAt = performance.now();
    this.peek(PAGE_LEAVE_MS);
  }

  /** What the lines are in, and can be put into. */
  setTranslation(n: Translation): void {
    const was = this.translation;
    this.translation = n;
    if (!was || was.from !== n.from || was.next !== n.next) {
      const codes = [...new Set([n.next, ...COMMON])].filter((c) => !sameLanguage(c, n.from));
      codes.sort((x, y) => COMMON.indexOf(x) - COMMON.indexOf(y));
      this.toLang.replaceChildren(
        ...options([
          ['', t('dual.none')],
          ...codes.map((c): [string, string] => [c, languageLabel(c)]),
        ]),
      );
    }
    this.toLang.value = n.to ?? '';
    this.stopTr.hidden = !n.to;
    this.endTr.hidden = !n.to;
    this.transRow.classList.toggle('on', Boolean(n.to));
    this.toLang.parentElement?.classList.toggle('on', Boolean(n.to));
    this.into.textContent = n.to ? languageLabel(n.to) : '';
    const q = n.question;
    this.choose.hidden = Boolean(q);
    this.either.hidden = !q;
    if (q && !was?.question) {
      const title = document.createElement('small');
      title.textContent = q.title;
      title.title = q.title;
      this.there.replaceChildren(t('tr.has', languageLabel(q.to)), title);
      this.turnTo('trans');
      this.peek(SAY_MS);
    }
    if (!n.can && this.menu.dataset.page === 'trans') this.turnTo();
  }

  /** What runs on this video, and what could. */
  setStatus(s: AiStatus, can: boolean, live: boolean): void {
    const ended = /^(unknown|error|synced|complete|identified|translated)$/.test(s.phase);
    if (ended && s.phase !== this.status.phase) {
      this.newsUntil = performance.now() + SAY_MS;
      this.told = '';
    }
    // What starts or ends is seen, also when it was started from the popup.
    if (ended ? s.phase !== this.status.phase : this.status.phase === 'idle' && s.phase !== 'idle')
      this.peek(SAY_MS);
    this.status = s;
    this.can = can;
    this.live = live;
    this.syncBar();
  }

  /**
   * Which language is second, or is looked for: '' for none, null where there can be none. Of a
   * file from disk nobody said which it is in: 'file'.
   */
  setPair(first: string, second: string | null): void {
    this.pairRow.hidden = second === null;
    const extra = second && second !== 'file' && !COMMON.includes(second) ? [second] : [];
    const codes = [...extra, ...COMMON].filter((c) => c === second || !sameLanguage(c, first));
    const all: [string, string][] = [
      ['', t('dual.none')],
      ...(second === 'file' ? ([['file', t('now.fromFile')]] as [string, string][]) : []),
      ...codes.map((c): [string, string] => [c, languageLabel(c)]),
    ];
    const key = all.map(([c]) => c).join();
    if (this.lang2.dataset.of !== key) {
      this.lang2.dataset.of = key;
      this.lang2.replaceChildren(...options(all));
    }
    if (this.lang2.value !== (second ?? '')) this.lang2.value = second ?? '';
  }

  /** The second subtitle, already on the first one's clock; none when empty. */
  setSecond(cues: Cue[], offsetMs: number, hidden: boolean): void {
    this.cues2 = cues;
    this.offset2 = offsetMs;
    this.hidden2 = hidden;
    this.redraw();
    this.syncBar();
  }

  setDual(d: Dual): void {
    this.dual = d;
    this.arrange();
    this.redraw();
  }

  /** Back to the start of the line being said, or of the one before. */
  repeat(): void {
    const at = repeatFrom(this.cues, this.video.currentTime * 1000 - this.offsetMs);
    if (at !== null) this.video.currentTime = Math.max(0, (at + this.offsetMs - 150) / 1000);
  }

  private redraw(): void {
    this.placed = '';
    this.first.shown = null;
    this.second.shown = null;
    this.trackBuilt = false;
  }

  /** The blocks in the order they are read on screen. */
  private order(): Block[] {
    return this.dual.place === 'below' ? [this.first, this.second] : [this.second, this.first];
  }

  private arrange(): void {
    this.top.replaceChildren();
    if (this.dual.place === 'top') {
      this.top.append(this.second.el);
      this.wrap.replaceChildren(this.first.el);
    } else this.wrap.replaceChildren(...this.order().map((b) => b.el));
  }

  /** The text on screen now, top to bottom, for tests. */
  text(): string {
    if (!this.host.isConnected) return '';
    return this.order()
      .filter((b) => !b.el.hidden && !b.held)
      .map((b) => b.el.textContent ?? '')
      .join(' / ');
  }

  /** True while the bar is showing. For tests. */
  barShown(): boolean {
    return this.bar.classList.contains('on');
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.folding);
    document.removeEventListener('pointermove', this.moved, { capture: true });
    document.removeEventListener('pointerdown', this.elsewhere, true);
    this.host.remove();
    if (this.track) {
      this.track.mode = 'disabled';
      for (const c of Array.from(this.track.cues ?? [])) this.track.removeCue(c);
    }
  }

  private readonly moved = (e: PointerEvent) => {
    this.pointer = { x: e.clientX, y: e.clientY };
    this.movedAt = performance.now();
    if (!this.player) return;
    // As it is now: a player may grow around a video that stays as it is.
    const r = playerRect(this.video, this.video.getBoundingClientRect());
    this.player = r;
    if (
      e.clientX >= r.left &&
      e.clientX <= r.right &&
      e.clientY >= r.top &&
      e.clientY <= r.bottom
    ) {
      this.barUntil = performance.now() + BAR_IDLE_MS;
    } else {
      // Off the video: fade soon, as a player's own controls do.
      this.barUntil = Math.min(this.barUntil, performance.now() + BAR_LEAVE_MS);
    }
  };

  /** A press on the player ends the search. */
  private readonly elsewhere = (e: Event) => {
    if (e.composedPath().includes(this.host)) return;
    this.search.close();
    this.fold();
  };

  /** Whether auto sync has put what is on the video in time. */
  setSynced(on: boolean): void {
    if (this.synced === on) return;
    this.synced = on;
    this.syncBar();
  }

  private syncBar(): void {
    this.readout.textContent = formatOffset(this.autoMs + this.offsetMs);
    const toggle = (b: HTMLButtonElement, hidden: boolean, label: string) => {
      b.title = label;
      b.setAttribute('aria-label', label);
      b.setAttribute('aria-pressed', String(hidden));
      b.querySelector('svg')?.replaceWith(icon(hidden ? ICON.show : ICON.hide));
      const s = b.querySelector('span');
      if (s) s.textContent = label;
    };
    toggle(this.hideBtn, this.hidden, t(this.hidden ? 'bar.show' : 'bar.hide'));
    toggle(this.hide2Btn, this.hidden2, t(this.hidden2 ? 'dual.show' : 'dual.hide'));

    const s = this.status;
    const runs = Boolean(this.runView.show(s));
    const some = this.cues.length > 0;
    const pressed = runs ? this.pressed(s) : null;
    this.showRun(pressed);
    this.menu.classList.toggle(
      'bare',
      !some || (runs && s.phase !== 'syncing' && s.phase !== 'translating'),
    );
    for (const e of this.extra) e.hidden = !this.cues2.length;
    for (const b of [this.syncBtn, this.identifyBtn, this.writeBtn]) {
      // Of a broadcast no file is known.
      b.hidden = !this.can || (this.live && b !== this.writeBtn);
      b.disabled = b === pressed;
    }
    const done = this.synced && s.phase !== 'syncing';
    this.syncTick.hidden = !done;
    this.syncBtn.setAttribute('aria-label', syncName(done));
    this.syncBtn.title = syncName(done);
    const n = this.translation;
    this.transRow.hidden = !n?.can;
    this.transBtn.disabled = this.transBtn === pressed;
    const far = progressOf(s);
    this.moreBtn.hidden = !far;
    this.progress.el.hidden = !far || !this.more;
    if (this.moreBtn.getAttribute('aria-expanded') !== String(this.more)) {
      this.moreBtn.setAttribute('aria-expanded', String(this.more));
      this.moreBtn.querySelector('svg')?.replaceWith(icon(this.more ? ICON.less : ICON.more));
    }
    if (far && this.more && this.menuOpen) this.drawProgress();

    const first = ((this.cues[0]?.start ?? 0) + this.offsetMs) / 1000;
    const missed = performance.now() < this.newsUntil && this.missed;
    const q = this.translation?.question;
    const no = { busy: false, found: false, none: false, asks: false };
    const { text, busy, found, none, asks } = q
      ? { ...no, text: t('tr.has', languageLabel(q.to)), found: true }
      : this.asking
        ? { ...no, text: t('step.search'), busy: true }
        : missed
          ? { ...no, text: missed, none: true }
          : {
              ...no,
              ...labelFor(s, {
                told: performance.now() < this.newsUntil ? this.told : '',
                fresh: performance.now() < this.newsUntil,
                lines: some,
                first: !this.live && first - this.video.currentTime > 1 ? first : null,
              }),
            };
    write(this.label, text);
    this.spin.hidden = !busy;
    this.check.hidden = !found;
    this.cross.hidden = !none;
    this.bar.classList.toggle('asks', Boolean(asks));
    this.bar.classList.toggle('press', Boolean(asks || none || (found && showOnly(s))));
    this.placed = '';
  }

  /** The button that what runs was started with. */
  private pressed(s: AiStatus): HTMLButtonElement {
    if (s.phase === 'syncing') return this.syncBtn;
    if (s.phase === 'translating') return this.transBtn;
    return s.find ? this.identifyBtn : this.writeBtn;
  }

  /**
   * What happens is told under its button, which turns and cannot be pressed meanwhile. The
   * others can: the one ends the other.
   */
  private showRun(at: HTMLButtonElement | null): void {
    this.run.hidden = !at;
    if (at && this.run.previousSibling !== at) at.after(this.run);
    if (this.turning.parentNode !== at) {
      this.turning.parentElement?.classList.remove('busy');
      this.turning.remove();
      at?.prepend(this.turning);
      at?.classList.add('busy');
    }
  }

  private drawProgress(): void {
    const far = progressOf(this.status);
    if (far) this.progress.show(far, this.near());
  }

  /** The popup shows the same of the video as the menu does. */
  near(): Near {
    const { currentTime, duration } = this.video;
    return {
      translation: this.translation,
      label: this.label.textContent ?? '',
      autoMs: this.autoMs,
      lines: marks(this.cues, duration),
      at: duration > 0 ? Math.min(1, currentTime / duration) : 0,
    };
  }

  /** The style of the subtitles is being set. */
  private get looking(): boolean {
    return this.menuOpen && this.menu.dataset.page === 'look';
  }

  /** Whether the bar has anything to offer on this video. */
  private get useful(): boolean {
    return this.barOn;
  }

  /**
   * Is its video still in the element? A page may put an ad or the next one there. After an ad,
   * or in another quality, the film itself has a new address, and is known by its length. What
   * is too short for the lines is an ad that came first: the subtitle is for what follows it.
   */
  here(): boolean {
    const { film, cues } = this;
    // No subtitle, so nothing that belongs to one film.
    if (!cues.length) return true;
    const { currentSrc: src } = this.video;
    const duration = lengthOf(this.video);
    const page = location.pathname + location.search;
    const here =
      src === film.src ||
      film.duration * 1000 <= (cues[cues.length >> 1]?.start ?? 0) ||
      (page === film.page && asLong(duration, film.duration));
    // Without a length it is between two videos, and may still have the address of the first.
    if (here && duration) {
      this.film = { src, duration, page: src === film.src ? film.page : page };
    }
    return here;
  }

  private readonly tick = () => {
    this.raf = requestAnimationFrame(this.tick);
    const fs = fullscreenElement();
    const here = this.here();
    const native = here && fs === this.video;
    this.syncTrack(native);
    const rect = this.video.getBoundingClientRect();
    const visible =
      here &&
      !native &&
      this.video.isConnected &&
      rect.width > 1 &&
      rect.height > 1 &&
      (!fs || contains(fs, this.video));
    // A button reached with the keyboard keeps the bar up while it has focus; one that was
    // clicked has it too, and does not.
    // The same while something runs and somebody points at it, to read how it goes. A mouse that
    // was only left there is not in the way of the film for long, unless the details are open.
    const read =
      this.menuOpen &&
      (Boolean(this.menu.dataset.page) ||
        (!this.run.hidden && (this.more || performance.now() - this.movedAt < READ_MS))) &&
      this.bar.matches(':hover');
    const up =
      this.useful &&
      (performance.now() < this.barUntil ||
        Boolean(this.held?.moved) ||
        read ||
        this.bar.querySelector(':focus-visible') !== null);
    if (!up) {
      this.bar.classList.remove('on');
      this.fold();
    }
    // Hidden subtitles keep the box while there is a bar to bring them back. Without any it is
    // there for the bar alone, which the keyboard finds also when it is not seen.
    if (!visible || (this.hidden && !this.barOn) || (!this.cues.length && !this.useful)) {
      if (!visible) this.player = null;
      if (this.host.isConnected) this.host.remove();
      return;
    }
    const parent = fs ?? document.body ?? document.documentElement;
    if (this.host.parentNode !== parent) parent.appendChild(this.host);
    this.place(rect);
    this.paint();
    if (!this.useful) this.search.close();
    if (this.menu.hidden === this.menuOpen) {
      this.menu.hidden = !this.menuOpen;
      this.bar.classList.toggle('open', this.menuOpen);
      this.chip.setAttribute('aria-expanded', String(this.menuOpen));
    }
    this.bar.hidden = !this.useful || this.search.open;
    this.bar.classList.toggle('on', up);
  };

  private place(r: DOMRect): void {
    const fs = Math.max(11, (r.height * this.style.size) / 100);
    const key = `${r.left},${r.top},${r.width},${r.height},${fs}`;
    if (key === this.placed) return;
    this.placed = key;
    this.host.style.cssText = [
      'all:initial',
      'position:fixed',
      `left:${r.left}px`,
      `top:${r.top}px`,
      `width:${r.width}px`,
      `height:${r.height}px`,
      'pointer-events:none',
      'z-index:2147483647',
      'display:block',
      `font-size:${fs.toFixed(1)}px`,
    ].join(';');
    const edge = (r.height * this.style.bottom) / 100;
    this.wrap.style.bottom = `${edge.toFixed(1)}px`;
    const player = playerRect(this.video, r);
    this.player = player;
    const wide = player.width - 2 * EDGE;
    const at = hangs(spot, this.room(), this.menuOpen ? MENU : 0, wide);
    const { bar, search } = this;
    // The search takes the menu's place, but its field stays where it is as titles come.
    const list = Math.min(380, Math.max(110, r.height * 0.75 - EDGE));
    const under = r.height - 2 * EDGE - list;
    const down = at.up ? r.height - 2 * EDGE - LABEL - at.y : at.y;
    for (const [e, y] of [
      [bar, at.y],
      [search.el, Math.max(0, Math.min(down, under))],
    ] as const) {
      const x = `${at.x + EDGE + (at.right ? r.right - player.right : player.left - r.left)}px`;
      e.style.left = at.right ? 'auto' : x;
      e.style.right = at.right ? x : 'auto';
      const up = at.up && e === bar;
      e.style.top = up ? 'auto' : `${y + EDGE}px`;
      e.style.bottom = up ? `${y + EDGE}px` : 'auto';
      e.style.maxWidth = `${wide}px`;
    }
    bar.style.flexDirection = at.up ? 'column-reverse' : 'column';
    bar.style.alignItems = at.right === isRtl() ? 'flex-start' : 'flex-end';
    // Clear of the label, where that is up there too and the two would meet.
    const met = this.barOn && down < LABEL;
    this.top.style.top = `${Math.max(edge, met ? down + EDGE + LABEL + 4 : 0).toFixed(1)}px`;
    for (const w of [this.wrap, this.top]) {
      w.style.fontFamily = FAMILY[this.style.font];
      w.style.fontWeight = String(this.style.weight);
    }
    this.second.el.style.fontSize = `${this.dual.size}em`;
    // As much of a list as there is room for over the lines.
    const room = (part: number) => `${Math.max(110, r.height * part - EDGE).toFixed(0)}px`;
    this.menu.style.maxHeight = room(0.9 - (LABEL + at.y) / r.height);
    search.el.style.maxHeight = `${list.toFixed(0)}px`;
  }

  private paint(): void {
    const ms = this.video.currentTime * 1000;
    const { first, second } = this;
    const now = this.hidden ? [] : cuesAt(this.cues, ms, this.offsetMs);
    // There is something to see it on, also where nobody speaks.
    const one =
      now.length || !this.looking ? now : [{ start: -1, end: -1, text: t('style.sample') }];
    const two =
      this.hidden || this.hidden2 ? [] : cuesAt(this.cues2, ms, this.offsetMs + this.offset2);
    const [upper, lower] = this.order() as [Block, Block];
    const lowerWasUp = !lower.el.hidden;
    const rolls = this.live && one === now;
    first.el.classList.toggle('roll', rolls);
    const drawn1 = rolls
      ? this.drawRoll(first, ms - this.offsetMs)
      : this.draw(first, one, this.style.color);
    const drawn2 = this.draw(second, two, secondColor(this.style, this.dual));
    const upperDrawn = upper === first ? drawn1 : drawn2;
    if (this.placed !== this.lay || drawn1 || drawn2) {
      this.lay = this.placed;
      for (const l of this.lifted) l.place();
    }
    // When the lower line ends first it keeps its place, unseen, so the upper one does
    // not drop into it halfway through being read.
    if (upperDrawn || upper.el.hidden) this.hold(lower, false);
    else if (lower.el.hidden && lowerWasUp && this.dual.place !== 'top') this.hold(lower, true);

    const blur = this.dual.blur && !this.video.paused && !second.el.hidden;
    second.el.classList.toggle('blur', blur && !this.pointed(second.el));
  }

  /** The lines of a broadcast, word by word. */
  private drawRoll(b: Block, ms: number): boolean {
    const wide = this.host.clientWidth * 0.9;
    const em = Number.parseFloat(this.host.style.fontSize) || 20;
    b.el.style.width = `${Math.min(21, wide / em).toFixed(1)}em`;
    const most = Math.max(16, Math.min(ROLL_CHARS, Math.floor(wide / em / 0.52)));
    const lines = this.hidden
      ? []
      : this.roll.step(this.cues, ms, performance.now(), most).map((l) => this.said(l));
    const text = lines.join('\n');
    return this.draw(b, text ? [{ start: 0, end: 0, text }] : [], this.style.color, text);
  }

  /** Draws the cues in their block. False when they are what is there already. */
  private draw(
    b: Block,
    active: Cue[],
    color: string,
    key = active.map((c) => `${c.start}-${c.end}`).join(','),
  ): boolean {
    if (key === b.shown) return false;
    b.shown = key;
    this.hold(b, false);
    const lines = active.flatMap((c) => cueLines(this.said(c.text)));
    b.el.hidden = !lines.length;
    // The old line stays inside its hidden block, for hold().
    if (!lines.length) return true;
    const shadow = edgeShadow(this.style.edge);
    const box = rgba(this.style.boxColor, this.style.box);
    b.el.replaceChildren(
      ...lines.map((spans) => {
        const line = document.createElement('div');
        line.className = 'line';
        // Two languages at once can run in two directions.
        line.dir = 'auto';
        line.style.color = color;
        line.style.background = box;
        line.style.textShadow = shadow;
        for (const s of spans) {
          let node: Node = document.createTextNode(s.text);
          for (const tag of ['u', 'i', 'b'] as const) {
            if (!s[tag]) continue;
            const el = document.createElement(tag);
            el.append(node);
            node = el;
          }
          line.append(node);
        }
        return line;
      }),
    );
    return true;
  }

  private hold(b: Block, on: boolean): void {
    if (b.held === on) return;
    b.held = on;
    b.el.hidden = !on;
    b.el.style.visibility = on ? 'hidden' : '';
  }

  private pointed(e: HTMLElement): boolean {
    if (!this.pointer) return false;
    const { x, y } = this.pointer;
    const r = e.getBoundingClientRect();
    return x >= r.left - 8 && x <= r.right + 8 && y >= r.top - 8 && y <= r.bottom + 8;
  }

  private said(text: string): string {
    return this.removeHi ? withoutHearingImpaired(text) : text;
  }

  /** The native track exists only once the video itself has been fullscreen. */
  private syncTrack(native: boolean): void {
    if (!native) {
      if (this.track && this.track.mode !== 'disabled') this.track.mode = 'disabled';
      return;
    }
    if (!this.track) this.track = this.video.addTextTrack('subtitles', 'SubtitleDB', this.language);
    if (!this.trackBuilt) {
      for (const c of Array.from(this.track.cues ?? [])) this.track.removeCue(c);
      const add = (cues: Cue[], line?: number) => {
        for (const c of cues) {
          if (c.end <= 0 || !c.text) continue;
          const v = new VTTCue(Math.max(0, c.start) / 1000, c.end / 1000, c.text);
          if (line !== undefined) v.line = line;
          this.track?.addCue(v);
        }
      };
      const moved = (cues: Cue[], by: number) =>
        cues.map((c) => ({ start: c.start + by, end: c.end + by, text: this.said(c.text) }));
      const one = moved(this.cues, this.offsetMs);
      // A track cannot blur a line, so one that should be is left out.
      const two =
        this.hidden2 || this.dual.blur ? [] : moved(this.cues2, this.offsetMs + this.offset2);
      if (!two.length) add(one);
      else if (this.dual.place === 'top') {
        add(one);
        add(two, 0);
      } else add(this.dual.place === 'below' ? stacked(one, two) : stacked(two, one));
      this.trackBuilt = true;
    }
    const want = this.hidden ? 'disabled' : 'showing';
    if (this.track.mode !== want) this.track.mode = want;
  }
}

function fullscreenElement(): Element | null {
  const d = document as Document & { webkitFullscreenElement?: Element | null };
  return d.fullscreenElement ?? d.webkitFullscreenElement ?? null;
}

/** contains() that also looks through shadow roots. */
function contains(outer: Element, inner: Node): boolean {
  let n: Node | null = inner;
  while (n) {
    if (n === outer) return true;
    n = n.parentNode ?? (n instanceof ShadowRoot ? n.host : null);
  }
  return false;
}
