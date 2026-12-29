/**
 * How far a run is, for who wants to know: a part of the menu that opens on a press. It has what
 * is known of the run and nothing else: the film as a strip needs its length, a larger model is
 * there on some devices only, and a player that is fed bit by bit tells no speed.
 */
import type { Cue } from '@subtitledb/core';
import { languageLabel, num, t } from './i18n.js';
import type { AiStatus } from './shared.js';
import { clock, mb } from './steps.js';

export interface Row {
  label: string;
  value: string;
  /** 0 to 1. */
  part?: number;
}

export interface Progress {
  rows: Row[];
  /** What each model has written, in parts of the whole: from, to. */
  strip: Array<Array<[number, number]>>;
}

const percent = (part: number) => `${num(Math.floor(part * 100))}%`;
const share = (part: number) => Math.max(0, Math.min(1, part));

/** Null where there is nothing to tell. */
export function progressOf(s: AiStatus): Progress | null {
  const rows: Row[] = [];
  const row = (label: string, value: string, part?: number) =>
    rows.push({ label, value, ...(part === undefined ? {} : { part: share(part) }) });
  const coming =
    s.phase === 'loading' && s.step === 'model' ? s : s.phase === 'hearing' ? s.model : null;
  if (coming?.total && coming.loaded < coming.total)
    row(
      t('step.model'),
      `${mb(coming.loaded)} / ${mb(coming.total)}`,
      coming.loaded / coming.total,
    );
  // Between two steps too, or it would be gone from under the pointer for a moment.
  else if (s.phase === 'loading' || s.phase === 'listening') row(t('step.model'), t('ai.engine'));

  let strip: Progress['strip'] = [];
  if (s.phase === 'hearing') {
    if (s.limit > 0)
      row(t('ai.listening'), `${clock(s.heard)} / ${clock(s.limit)}`, s.heard / s.limit);
    if (s.asked) row(t('step.search'), `${num(s.asked)} / ${num(s.tries)}`);
  }
  if (s.phase === 'live') {
    const long = Number.isFinite(s.duration) && s.duration > 0;
    if (long) {
      const heard = s.heard ?? [];
      const done = heard.map((l) => l.reduce((n, [a, b]) => n + b - a, 0) / s.duration);
      strip = heard.map((l) =>
        l.map(([a, b]): [number, number] => [share(a / s.duration), share(b / s.duration)]),
      );
      const [small = s.covered / s.duration, large] = done;
      row(t(large === undefined ? 'step.model' : 'run.small'), percent(share(small)), small);
      if (large !== undefined) row(t('run.large'), percent(share(large)), large);
    } else if (s.covered > 0) row(t('ai.listening'), clock(s.covered));
    if (s.firstMs) row(t('run.first'), `${(s.firstMs / 1000).toFixed(1)} s`);
    if (s.speed)
      row(t('run.speed'), `${s.speed < 10 ? s.speed.toFixed(1) : num(Math.round(s.speed))}×`);
  }
  if ((s.phase === 'live' || s.phase === 'hearing') && s.language)
    row(t('settings.language'), languageLabel(s.language));
  return rows.length ? { rows, strip } : null;
}

export const PROGRESS_CSS = `
.bar .prog{padding:4px 8px 8px;display:flex;flex-direction:column;gap:7px}
.bar .prog .film{position:relative;height:18px;border-radius:4px;overflow:hidden;background:rgba(255,255,255,.12);direction:ltr}
.bar .prog .film i{position:absolute;top:0;bottom:0;min-width:1px;background:rgba(10,132,255,.55)}
.bar .prog .film i.large{background:#0a84ff}
.bar .prog .film i.said{top:11px;min-width:1px;background:rgba(255,255,255,.8)}
.bar .prog .film i.at{width:2px;margin-left:-1px;background:#fff}
.bar .prog .is{display:grid;grid-template-columns:1fr auto;gap:4px 8px;line-height:1.3}
.bar .prog .is span{color:rgba(235,235,245,.6);overflow:hidden;text-overflow:ellipsis}
.bar .prog .is b{font-weight:500}
.bar .prog .is div{grid-column:1/-1;height:3px;border-radius:2px;overflow:hidden;background:rgba(255,255,255,.14)}
.bar .prog .is div i{display:block;height:100%;background:#0a84ff}`;

/** The film's lines are drawn as at most so many marks. */
const MARKS = 200;

/** Draws it. The film's own lines, and where the viewer is, go on the strip. */
export class ProgressView {
  readonly el = document.createElement('div');
  private drawn = '';

  constructor() {
    this.el.className = 'prog';
  }

  show(p: Progress, cues: readonly Cue[], at: number, duration: number): void {
    const lines = p.strip.length ? marks(cues, duration) : [];
    const now = duration > 0 ? share(at / duration) : 0;
    const key = JSON.stringify([p, lines.length, now.toFixed(3)]);
    if (key === this.drawn) return;
    this.drawn = key;
    const kids: HTMLElement[] = [];
    if (p.strip.length) {
      const film = document.createElement('div');
      film.className = 'film';
      const mark = (kind: string, a: number, b?: number) => {
        const i = document.createElement('i');
        i.className = kind;
        i.style.left = `${(a * 100).toFixed(2)}%`;
        if (b !== undefined) i.style.width = `${((b - a) * 100).toFixed(2)}%`;
        film.append(i);
      };
      p.strip.forEach((l, n) => {
        for (const [a, b] of l) mark(n ? 'large' : 'small', a, b);
      });
      for (const [a, b] of lines) mark('said', a, b);
      mark('at', now);
      kids.push(film);
    }
    for (const { label, value, part } of p.rows) {
      const is = document.createElement('div');
      is.className = 'is';
      const name = document.createElement('span');
      name.textContent = label;
      const v = document.createElement('b');
      v.textContent = value;
      is.append(name, v);
      if (part !== undefined) {
        const bar = document.createElement('div');
        const i = document.createElement('i');
        i.style.width = `${(part * 100).toFixed(1)}%`;
        bar.append(i);
        is.append(bar);
      }
      kids.push(is);
    }
    this.el.replaceChildren(...kids);
  }
}

/** Where somebody speaks, in parts of the film. Lines too near to be told apart are one. */
export function marks(cues: readonly Cue[], duration: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (!(duration > 0)) return out;
  for (const c of cues) {
    const a = share(c.start / 1000 / duration);
    const b = share(c.end / 1000 / duration);
    const last = out.at(-1);
    if (last && a - last[1] < 1 / MARKS) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}
