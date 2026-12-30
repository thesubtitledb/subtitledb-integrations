/** A title that is wider than its place goes to its end and back while the mouse is on it. */

/** Pixels in a second. */
const SPEED = 45;
/** Before it goes, and at its end. */
const REST_MS = 350;
const READ_MS = 1200;

function start(el: HTMLElement): Animation | null {
  const over = el.clientWidth ? el.scrollWidth - el.clientWidth : 0;
  if (over <= 1) return null;
  const go = (over / SPEED) * 1000;
  const all = REST_MS + 2 * go + READ_MS;
  const [here, there] = [{ textIndent: '0px' }, { textIndent: `${-over}px` }];
  el.style.textOverflow = 'clip';
  return el.animate(
    [
      { ...here, offset: 0 },
      { ...here, offset: REST_MS / all },
      { ...there, offset: (REST_MS + go) / all },
      { ...there, offset: (REST_MS + go + READ_MS) / all },
      { ...here, offset: 1 },
    ],
    { duration: all, iterations: Number.POSITIVE_INFINITY },
  );
}

/** For each `titles` in one of `rows` under `root`, those that come later too. */
export function glide(root: HTMLElement, rows: string, titles: string): void {
  let on: Element | null = null;
  let runs: Array<[HTMLElement, Animation | null]> = [];
  const to = (row: Element | null) => {
    if (row === on) return;
    on = row;
    for (const [el, run] of runs) {
      run?.cancel();
      el.style.textOverflow = '';
    }
    runs = [...(row?.querySelectorAll<HTMLElement>(titles) ?? [])].map((el) => [el, start(el)]);
  };
  root.addEventListener('pointerover', (e) => to((e.target as Element).closest(rows)));
  root.addEventListener('pointerleave', () => to(null));
}
