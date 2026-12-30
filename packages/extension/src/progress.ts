/**
 * How far a run is, for who wants to know: a part of the menu that opens on a press. It has what
 * is known of the run and nothing else: the film as a strip needs its length, a larger model is
 * there on some devices only, and a player that is fed bit by bit tells no speed.
 */
import type { Cue } from '@subtitledb/core';
import { languageLabel, num, t } from './i18n.js';
import type { AiStatus, Said, Translation } from './shared.js';
import { clock, lineFor, mb } from './steps.js';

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
  /** The last lines that were heard. */
  said: Said[];
}

const LINES = 4;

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
  else if ((s.phase === 'loading' && !s.waits) || s.phase === 'listening')
    row(t('step.model'), t('ai.engine'));

  let strip: Progress['strip'] = [];
  if (s.phase === 'hearing') {
    // How far it has listened is said above these already.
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
  const said = s.phase === 'live' || s.phase === 'hearing' ? s.said.slice(-LINES) : [];
  return rows.length ? { rows, strip, said } : null;
}

/** Its colours are the page's: --dim, --line, --mark and --tint. */
export const RUN_CSS = `
.run b,.run small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;line-height:1.4;font-weight:500}
.run small{color:var(--dim);font-weight:400;min-height:1.4em}
.run .bit{height:3px;margin-top:6px;border-radius:2px;overflow:hidden;background:var(--line);direction:ltr}
.run .bit i{display:block;height:100%;border-radius:2px;background:var(--tint);transition:width .4s linear}
.prog{display:flex;flex-direction:column;gap:7px;font-size:12px}
.prog .film{position:relative;height:18px;border-radius:4px;overflow:hidden;background:var(--line);direction:ltr}
.prog .film i{position:absolute;top:0;bottom:0;min-width:1px;background:var(--tint);opacity:.55}
.prog .film i.large{opacity:1}
.prog .film i.said{top:11px;background:var(--mark);opacity:1}
.prog .film i.at{width:2px;margin-left:-1px;background:var(--mark);opacity:1}
.prog .is{display:grid;grid-template-columns:1fr auto;gap:4px 8px;line-height:1.3}
.prog .is span{color:var(--dim);overflow:hidden;text-overflow:ellipsis}
.prog .is b{font-weight:500}
.prog .is div{grid-column:1/-1;height:3px;border-radius:2px;overflow:hidden;background:var(--line)}
.prog .is div i{display:block;height:100%;background:var(--tint)}
.prog .said p{display:flex;gap:8px;margin:0;line-height:1.4;color:var(--dim);white-space:normal}
.prog .said p:last-child{color:inherit}
.prog .said time{flex:none;min-width:30px;font-variant-numeric:tabular-nums}`;

/**
 * What runs, in one line, with the last words that were heard and how far it is. The popup and
 * the menu on the video both show this one.
 */
export class RunView {
  readonly el = document.createElement('div');
  private readonly text = document.createElement('b');
  private readonly more = document.createElement('small');
  private readonly bar = document.createElement('i');

  constructor() {
    this.el.className = 'run';
    this.more.dir = 'auto';
    const bit = document.createElement('div');
    bit.className = 'bit';
    bit.append(this.bar);
    this.el.append(this.text, this.more, bit);
  }

  /** What it says, or '' where nothing runs. Its size stays, for what is under it. */
  show(s: AiStatus): string {
    const { text, more, part = 0 } = lineFor(s);
    if (this.text.textContent !== text) this.text.textContent = text;
    if (this.more.textContent !== more) this.more.textContent = more;
    this.bar.style.width = `${(part * 100).toFixed(1)}%`;
    return text;
  }
}

/** Of the video, for the strip, in parts of its length: where somebody speaks, and the viewer. */
export interface Near {
  /** What auto sync has moved the lines by. */
  autoMs?: number;
  translation: Translation | null;
  /** What the label says. */
  label: string;
  lines: Array<[number, number]>;
  at: number;
}

/** The film's lines are drawn as at most so many marks. */
const MARKS = 200;

/** Draws it. The film's own lines, and where the viewer is, go on the strip. */
export class ProgressView {
  readonly el = document.createElement('div');
  private drawn = '';

  constructor() {
    this.el.className = 'prog';
  }

  show(p: Progress, { lines, at }: Pick<Near, 'lines' | 'at'>): void {
    const key = JSON.stringify([p, lines.length, at.toFixed(3)]);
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
      mark('at', at);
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
    if (p.said.length) {
      const said = document.createElement('div');
      said.className = 'said';
      for (const { at, text } of p.said) {
        const line = document.createElement('p');
        const time = document.createElement('time');
        time.textContent = clock(at);
        const words = document.createElement('span');
        words.dir = 'auto';
        words.textContent = text;
        line.append(time, words);
        said.append(line);
      }
      kids.push(said);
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
