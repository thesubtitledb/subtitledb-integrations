/** A subtitle's lines as sentences for the translator, and back. */

const DASH = /^[-‐–—]\s*/;
/** Longer than this it is put on two lines. */
const WIDE = 42;

export interface Parts {
  /** What is translated: one for each who speaks. */
  texts: string[];
  /** Which of them had a dash. */
  dashes: boolean[];
  italic: boolean;
}

export function partsOf(text: string): Parts {
  const raw = text.replace(/\{\\[^}]*\}/g, '');
  const italic = /^\s*<i>[\s\S]*<\/i>\s*$/i.test(raw) && raw.split(/<i>/i).length === 2;
  const lines = raw
    .split('\n')
    .map((l) => l.replace(/<[^>]+>/g, '').trim())
    .filter(Boolean);
  const two = lines.length > 1 && lines.slice(1).every((l) => DASH.test(l));
  return {
    italic,
    dashes: two ? lines.map((l) => DASH.test(l)) : [],
    texts: two ? lines.map((l) => l.replace(DASH, '')) : lines.length ? [lines.join(' ')] : [],
  };
}

export function joined(p: Parts, out: string[]): string {
  const text = p.dashes.length
    ? out.map((o, i) => (p.dashes[i] ? '- ' : '') + o.trim().replace(DASH, '')).join('\n')
    : wrap((out[0] ?? '').trim());
  return text && p.italic ? `<i>${text}</i>` : text;
}

/** Broken at the space that is nearest to its middle. */
function wrap(text: string): string {
  if (text.length <= WIDE) return text;
  const mid = text.length / 2;
  let best = -1;
  for (let i = text.indexOf(' '); i >= 0; i = text.indexOf(' ', i + 1))
    if (best < 0 || Math.abs(i - mid) < Math.abs(best - mid)) best = i;
  return best < 0 ? text : `${text.slice(0, best)}\n${text.slice(best + 1)}`;
}
