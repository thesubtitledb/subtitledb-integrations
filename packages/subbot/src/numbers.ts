/**
 * Numbers in English as subtitles have them: in digits from eleven on. One that begins
 * with a capital begins a sentence or is a name, and stays in words.
 */
const ONES =
  'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen';
const TENS = 'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';
const WORTH = new Map([
  ...ONES.split('|').map((w, i): [string, number] => [w, i]),
  ...TENS.split('|').map((w, i): [string, number] => [w, 20 + 10 * i]),
]);
const WORD = `(?:${ONES}|${TENS}|hundred|thousand|million|billion)`;
const ORDINAL =
  '(?:first|second|third|(?:four|fif|six|seven|eigh|nin|ten|eleven|twelf|\\w+teen|\\w+tie)th)';
/** All words of numbers in a row, and what may come right after them. */
const RUN = new RegExp(
  `\\b(${WORD}(?:(?:(?<=hundred|thousand) and| point| oh)?[ -]${WORD})*)( percent)?((?: and)?[ -]${ORDINAL})?\\b`,
  'gi',
);

/** What the words come to, or null when they are not one number. */
function worth(words: string[]): number | null {
  let thousands = 0;
  let n: number | null = null;
  for (const w of words) {
    const v = WORTH.get(w);
    if (w === 'thousand' && n && !thousands) [thousands, n] = [1000 * n, 0];
    else if (w === 'hundred' && n && n < 20) n *= 100;
    // Nineteen sixty-eight, and nineteen oh eight. Sixteen, seventeen is no year.
    else if (n && n > 15 && n < 21 && (w === 'oh' || (v && v > 9 && v !== n + 1)))
      n = 100 * n + (v ?? 0);
    else if (v === undefined) return null;
    else if (n === null || n % 100 === 0) n = (n ?? 0) + v;
    else if (n > 19 && n % 10 === 0 && v && v < 10) n += v;
    else return null;
  }
  return n === null ? null : thousands + n;
}

export function digits(text: string): string {
  return text.replace(RUN, (all, run: string, percent = '', ordinal = '') => {
    if (ordinal || /^[A-Z]/.test(run)) return all;
    const [, whole = '', part = '', big = ''] =
      /^(.+?)(?: point (.+?))?( [mb]illion)?$/.exec(run) ?? [];
    const n = worth(whole.split(/ and |[ -]/));
    const after = part ? part.split(' ').map((w) => WORTH.get(w) ?? 10) : [];
    if (n === null || after.some((d) => d > 9)) return all;
    if (n < 11 && !part && !percent) return all;
    const said = n < 10_000 ? String(n) : n.toLocaleString('en-US');
    return said + (part && `.${after.join('')}`) + big + (percent && '%');
  });
}
