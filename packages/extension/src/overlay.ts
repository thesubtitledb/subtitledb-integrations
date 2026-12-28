/**
 * Draws subtitles over a video without touching the player.
 *
 * An overlay rather than a text track, because the players that matter most (Netflix,
 * Prime Video, Disney+, Max) hide every track they did not add themselves. The overlay
 * is a fixed box laid over the video's rectangle, moved inside the fullscreen element
 * when the page goes fullscreen so it stays in the top layer. When the <video> itself
 * is the fullscreen element nothing can sit over it, so the same cues go on a native
 * text track for exactly that time.
 *
 * The box also holds the control bar: a small pill at the top of the video that
 * appears while the pointer moves over it, to move the lines, resize them, hide them
 * or take them off without opening the popup.
 *
 * A second subtitle, in another language, is drawn as a block of its own under or over
 * the first, or at the top of the video.
 */
import type { Cue } from '@subtitledb/core';
import { cueLines, cuesAt, formatOffset, repeatFrom, stacked } from './cues.js';
import { withoutHearingImpaired } from './hi.js';
import {
  type BarText,
  type Dual,
  type Edge,
  type Font,
  type Style,
  secondColor,
} from './shared.js';

const CSS = `
:host{all:initial}
[hidden]{display:none!important}
.wrap{position:absolute;left:0;right:0;display:flex;flex-direction:column;align-items:center;
  gap:.2em;padding:0 5%;pointer-events:none;line-height:1.25}
.sub{display:flex;flex-direction:column;align-items:center;gap:.06em;max-width:100%}
.sub.blur{filter:blur(.3em)}
.line{padding:.04em .34em;border-radius:.14em;text-align:center;white-space:pre-wrap;
  -webkit-box-decoration-break:clone;box-decoration-break:clone}
.bar{position:absolute;top:12px;left:50%;transform:translate(-50%,-6px);display:flex;align-items:center;
  gap:2px;padding:4px;border-radius:999px;background:rgba(44,44,46,.86);color:#fff;
  -webkit-backdrop-filter:blur(20px) saturate(180%);backdrop-filter:blur(20px) saturate(180%);
  box-shadow:0 0 0 .5px rgba(255,255,255,.12),0 6px 20px rgba(0,0,0,.35);
  font:500 13px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,sans-serif;
  opacity:0;pointer-events:none;transition:opacity .35s ease,transform .35s ease;white-space:nowrap;
  font-variant-numeric:tabular-nums}
.bar.on{opacity:1;transform:translate(-50%,0);pointer-events:auto;transition-duration:.15s}
.bar button{all:unset;box-sizing:border-box;height:30px;min-width:30px;padding:0 10px;border-radius:999px;
  display:inline-flex;align-items:center;justify-content:center;cursor:pointer;color:inherit}
.bar button:hover{background:rgba(255,255,255,.14)}
.bar button[aria-pressed=true]{color:rgba(235,235,245,.45)}
.bar button:active{background:rgba(255,255,255,.24)}
.bar button:focus-visible{outline:2px solid #0a84ff;outline-offset:1px}
.bar output{min-width:52px;padding:0 6px;text-align:center;color:rgba(235,235,245,.6)}
.bar i{width:1px;height:16px;background:rgba(255,255,255,.18);margin:0 3px}
.bar svg{width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
@media (prefers-reduced-motion:reduce){.bar{transition:none}}
`;

/** The bar fades this long after the pointer last moved over the video. */
const BAR_IDLE_MS = 2500;
/** And this long after the pointer leaves the bar or the video. */
const BAR_LEAVE_MS = 600;
/** The top of the video the bar takes, in px. */
const BAR_ROOM = 58;
/** A video narrower than this has no room for the second subtitle's buttons. */
const BAR_WIDE = 460;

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

export interface OverlayOptions {
  style: Style;
  offsetMs?: number;
  hidden?: boolean;
  language?: string;
  removeHi?: boolean;
  /** The bar's labels, or null for no bar. */
  bar?: BarText | null;
  rtl?: boolean;
  dual: Dual;
  /** What the bar's buttons do; the content script owns the state. */
  actions?: {
    shift(deltaMs: number): void;
    size(delta: number): void;
    hide(): void;
    remove(): void;
    swap(): void;
    hideSecond(): void;
    /** Left out on a site whose player breaks when it is seeked from outside. */
    repeat?: () => void;
  };
}

type IconName = 'earlier' | 'later' | 'hide' | 'show' | 'remove' | 'swap' | 'repeat';

/** Icon paths; built with createElementNS, as pages with Trusted Types refuse innerHTML. */
const ICON: Record<IconName, string[]> = {
  swap: ['M6.5 16V4M3 7.5 6.5 4 10 7.5', 'M13.5 4v12M10 12.5l3.5 3.5 3.5-3.5'],
  repeat: ['M4 10a6 6 0 1 0 2-4.5L4 7.3', 'M4 3.5v3.8h3.8'],
  earlier: ['M8 5 3 10l5 5M3 10h11'],
  later: ['M12 5l5 5-5 5M17 10H6'],
  hide: ['M2 10s3-6 8-6 8 6 8 6-3 6-8 6-8-6-8-6Z', 'M12.5 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z'],
  show: [
    'M3 3l14 14',
    'M8.5 4.2A8 8 0 0 1 10 4c5 0 8 6 8 6a14 14 0 0 1-2.6 3.3',
    'M5.6 6.1C3.4 7.6 2 10 2 10s3 6 8 6a7.6 7.6 0 0 0 3.6-.9',
  ],
  remove: ['M5 5l10 10M15 5 5 15'],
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
  private readonly first = block();
  private readonly second = block();
  private cues2: Cue[] = [];
  private offset2 = 0;
  private hidden2 = false;
  private dual: Dual;
  private pointer: { x: number; y: number } | null = null;
  /** The bar's buttons for the second subtitle. */
  private readonly extra: HTMLElement[] = [];
  private readonly hide2Btn: HTMLButtonElement | null = null;
  private readonly bar: HTMLDivElement | null = null;
  private readonly readout: HTMLOutputElement | null = null;
  private readonly hideBtn: HTMLButtonElement | null = null;
  private raf = 0;
  private placed = '';
  private track: TextTrack | null = null;
  private trackBuilt = false;
  private barUntil = 0;
  private overBar = false;
  private rect: DOMRect | null = null;
  /** The video that the subtitle is on, and the page it started on. */
  private film = { src: '', duration: 0, page: '' };
  private style: Style;
  private offsetMs: number;
  private hidden: boolean;
  private removeHi: boolean;

  constructor(
    readonly video: HTMLVideoElement,
    private cues: Cue[],
    private readonly o: OverlayOptions,
  ) {
    this.style = o.style;
    this.dual = o.dual;
    this.offsetMs = o.offsetMs ?? 0;
    this.hidden = o.hidden ?? false;
    this.removeHi = o.removeHi ?? false;
    this.host = document.createElement('tsdb-subtitles');
    const root = this.host.attachShadow({ mode: 'closed' });
    const sheet = document.createElement('style');
    sheet.textContent = CSS;
    this.wrap = document.createElement('div');
    this.wrap.className = 'wrap';
    this.top = document.createElement('div');
    this.top.className = 'wrap';
    root.append(sheet, this.top, this.wrap);
    this.arrange();
    if (o.bar && o.actions) {
      const a = o.actions;
      const t = o.bar;
      const bar = document.createElement('div');
      bar.className = 'bar';
      bar.setAttribute('role', 'toolbar');
      bar.setAttribute('aria-label', t.label);
      if (o.rtl) bar.dir = 'rtl';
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
      const readout = document.createElement('output');
      readout.dir = 'ltr';
      this.readout = readout;
      this.hideBtn = btn(t.hide, icon(ICON.hide), () => a.hide());
      bar.append(
        btn(t.earlier, icon(ICON.earlier), () => a.shift(-500)),
        readout,
        btn(t.later, icon(ICON.later), () => a.shift(500)),
        document.createElement('i'),
        btn(t.smaller, letter('−'), () => a.size(-0.4)),
        btn(t.bigger, letter('+'), () => a.size(0.4)),
        document.createElement('i'),
        this.hideBtn,
      );
      this.hide2Btn = btn(t.hideSecond, document.createTextNode('2'), () => a.hideSecond());
      this.extra.push(
        document.createElement('i'),
        btn(t.swap, icon(ICON.swap), () => a.swap()),
        this.hide2Btn,
      );
      if (a.repeat) this.extra.push(btn(t.repeat, icon(ICON.repeat), a.repeat));
      bar.append(
        ...this.extra,
        document.createElement('i'),
        btn(t.remove, icon(ICON.remove), () => a.remove()),
      );
      for (const ev of ['pointerdown', 'mousedown', 'dblclick'] as const) {
        // The player under the bar must not take these as a pause or fullscreen.
        bar.addEventListener(ev, (e) => e.stopPropagation());
      }
      bar.addEventListener('pointerenter', () => {
        this.overBar = true;
      });
      bar.addEventListener('pointerleave', () => {
        this.overBar = false;
        this.barUntil = performance.now() + BAR_LEAVE_MS;
      });
      root.append(bar);
      this.bar = bar;
      this.syncBar();
    }
    document.addEventListener('pointermove', this.moved, { capture: true, passive: true });
    this.tick();
  }

  setOffset(ms: number): void {
    this.offsetMs = ms;
    this.redraw();
    this.syncBar();
  }

  setStyle(s: Style): void {
    this.style = s;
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
    return this.bar?.classList.contains('on') ?? false;
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    document.removeEventListener('pointermove', this.moved, { capture: true });
    this.host.remove();
    if (this.track) {
      this.track.mode = 'disabled';
      for (const c of Array.from(this.track.cues ?? [])) this.track.removeCue(c);
    }
  }

  private readonly moved = (e: PointerEvent) => {
    this.pointer = { x: e.clientX, y: e.clientY };
    const r = this.rect;
    if (!r) return;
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

  private syncBar(): void {
    if (!this.readout || !this.hideBtn || !this.o.bar) return;
    this.readout.textContent = formatOffset(this.offsetMs);
    const label = this.hidden ? this.o.bar.show : this.o.bar.hide;
    this.hideBtn.title = label;
    this.hideBtn.setAttribute('aria-label', label);
    this.hideBtn.setAttribute('aria-pressed', String(this.hidden));
    this.hideBtn.replaceChildren(icon(this.hidden ? ICON.show : ICON.hide));
    if (this.hide2Btn) {
      const label2 = this.hidden2 ? this.o.bar.showSecond : this.o.bar.hideSecond;
      this.hide2Btn.title = label2;
      this.hide2Btn.setAttribute('aria-label', label2);
      this.hide2Btn.setAttribute('aria-pressed', String(this.hidden2));
    }
  }

  /**
   * Is its video still in the element? A page may put an ad or the next one there. After an ad,
   * or in another quality, the film itself has a new address, and is known by its length. What
   * is too short for the lines is an ad that came first: the subtitle is for what follows it.
   */
  here(): boolean {
    const { film, cues } = this;
    const { currentSrc: src, duration } = this.video;
    const page = location.pathname + location.search;
    const here =
      src === film.src ||
      film.duration * 1000 <= (cues[cues.length >> 1]?.start ?? 0) ||
      (page === film.page && Math.abs(duration - film.duration) < 0.5);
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
    // Hidden subtitles keep the box while there is a bar to bring them back.
    if (!visible || (this.hidden && !this.bar)) {
      this.rect = null;
      if (this.host.isConnected) this.host.remove();
      return;
    }
    this.rect = rect;
    const parent = fs ?? document.body ?? document.documentElement;
    if (this.host.parentNode !== parent) parent.appendChild(this.host);
    this.place(rect);
    this.paint();
    this.bar?.classList.toggle(
      'on',
      // A button reached with the keyboard keeps the bar up while it has focus.
      this.overBar || performance.now() < this.barUntil || this.bar.matches(':focus-within'),
    );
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
      'overflow:hidden',
      `font-size:${fs.toFixed(1)}px`,
    ].join(';');
    const edge = (r.height * this.style.bottom) / 100;
    this.wrap.style.bottom = `${edge.toFixed(1)}px`;
    // Clear of the control bar, which is up there too.
    this.top.style.top = `${Math.max(edge, this.bar ? BAR_ROOM : 0).toFixed(1)}px`;
    for (const w of [this.wrap, this.top]) {
      w.style.fontFamily = FAMILY[this.style.font];
      w.style.fontWeight = String(this.style.weight);
    }
    this.second.el.style.fontSize = `${this.dual.size}em`;
    for (const e of this.extra) e.hidden = !this.cues2.length || r.width < BAR_WIDE;
  }

  private paint(): void {
    const ms = this.video.currentTime * 1000;
    const { first, second } = this;
    const one = this.hidden ? [] : cuesAt(this.cues, ms, this.offsetMs);
    const two =
      this.hidden || this.hidden2 ? [] : cuesAt(this.cues2, ms, this.offsetMs + this.offset2);
    const [upper, lower] = this.order() as [Block, Block];
    const lowerWasUp = !lower.el.hidden;
    const drawn1 = this.draw(first, one, this.style.color);
    const drawn2 = this.draw(second, two, secondColor(this.style, this.dual));
    const upperDrawn = upper === first ? drawn1 : drawn2;
    // When the lower line ends first it keeps its place, unseen, so the upper one does
    // not drop into it halfway through being read.
    if (upperDrawn || upper.el.hidden) this.hold(lower, false);
    else if (lower.el.hidden && lowerWasUp && this.dual.place !== 'top') this.hold(lower, true);

    const blur = this.dual.blur && !this.video.paused && !second.el.hidden;
    second.el.classList.toggle('blur', blur && !this.pointed(second.el));
  }

  /** Draws the cues in their block. False when they are what is there already. */
  private draw(b: Block, active: Cue[], color: string): boolean {
    const key = active.map((c) => `${c.start}-${c.end}`).join(',');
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
    if (!this.track)
      this.track = this.video.addTextTrack('subtitles', 'SubtitleDB', this.o.language ?? '');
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
