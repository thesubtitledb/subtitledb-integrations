/** How subtitles look, in the menu on the video: the settings of the popup's style page. */
import { num, t } from './i18n.js';
import {
  BOX_COLORS,
  COLOR_NAMES,
  DEFAULT_STYLE,
  EDGES,
  FONTS,
  PRESETS,
  type Preset,
  STYLE_LIMITS,
  type Style,
  TEXT_COLORS,
  WEIGHTS,
} from './shared.js';

/** What the menu makes its rows with. */
export interface Kit {
  pair(label: string, ...kids: Node[]): HTMLElement;
  press(label: string, sign: string, fn: () => void): HTMLElement;
  choice(label: string, of: Array<[string, string]>, fn: (v: string) => void): HTMLSelectElement;
}

const STEPS = { size: 0.4, bottom: 2, box: 0.05 } as const;
const LABELS = { size: 'style.size', bottom: 'style.bottom', box: 'style.box' } as const;

export class Look {
  readonly rows: HTMLElement[] = [];
  private style = DEFAULT_STYLE;
  private readonly draw: Array<() => void> = [];

  constructor(kit: Kit, save: (next: Partial<Style>) => void) {
    const choice = (
      label: string,
      of: Array<[string, string]>,
      now: () => string,
      put: (v: string) => void,
    ) => {
      const s = kit.choice(t(label), of, put);
      this.draw.push(() => {
        s.value = now();
      });
      this.rows.push(kit.pair(t(label), s));
    };
    const names = Object.keys(PRESETS) as Preset[];
    const same = (a: Style) => JSON.stringify(PRESET_KEYS.map((k) => a[k]));
    choice(
      'style.presets',
      [['', '–'], ...names.map((n): [string, string] => [n, t(`preset.${n}`)])],
      () => names.find((n) => same(PRESETS[n]) === same(this.style)) ?? '',
      (v) => v && save(PRESETS[v as Preset]),
    );
    const one = <K extends keyof Style>(
      label: string,
      key: K,
      of: readonly Style[K][],
      name: string,
    ) =>
      choice(
        label,
        of.map((v) => [
          String(v),
          t(
            key.toLowerCase().includes('color')
              ? (COLOR_NAMES[String(v)] ?? String(v))
              : `${name}.${v}`,
          ),
        ]),
        () => String(this.style[key]),
        (v) => save({ [key]: of.find((x) => String(x) === v) } as Partial<Style>),
      );
    one('style.font', 'font', FONTS, 'font');
    one('style.weight', 'weight', WEIGHTS, 'weight');
    one('style.color', 'color', TEXT_COLORS, '');
    one('style.edge', 'edge', EDGES, 'edge');
    one('style.boxColor', 'boxColor', BOX_COLORS, '');
    for (const key of ['size', 'bottom', 'box'] as const) {
      const out = document.createElement('output');
      const [lo, hi] = STYLE_LIMITS[key];
      const by = (d: number) => () =>
        save({ [key]: Math.round(Math.min(hi, Math.max(lo, this.style[key] + d)) * 100) / 100 });
      this.draw.push(() => {
        out.textContent = `${num(key === 'box' ? Math.round(this.style.box * 100) : this.style[key])}%`;
      });
      const name = t(LABELS[key]);
      this.rows.push(
        kit.pair(
          name,
          kit.press(`${name} −`, '−', by(-STEPS[key])),
          out,
          kit.press(`${name} +`, '+', by(STEPS[key])),
        ),
      );
    }
  }

  show(style: Style): void {
    this.style = style;
    for (const d of this.draw) d();
  }
}

const PRESET_KEYS = Object.keys(DEFAULT_STYLE) as Array<keyof Style>;
