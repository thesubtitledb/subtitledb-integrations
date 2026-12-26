/** Which soundtrack is meant, where a film has several. */
import type { Sound } from '../asr/protocol.js';

/** A language written one way: `eng` is `en`. Empty for none. */
function tagOf(lang: string | null | undefined): string {
  try {
    return new Intl.Locale((lang ?? '').replace(/_/g, '-')).toString();
  } catch {
    return '';
  }
}

const family = (tag: string) => tag.split('-')[0];

/**
 * The one of `list` most like `want`: by its name first, since two can be in one language.
 * Undefined when none has that name or that language.
 */
export function pickSound<T>(
  list: readonly T[],
  want: Sound | undefined,
  of: (one: T) => {
    names?: Array<string | undefined>;
    lang: string | null | undefined;
    role?: string | undefined;
  },
): T | undefined {
  const tag = tagOf(want?.lang);
  let best: T | undefined;
  let most = 0;
  for (const one of list) {
    const { names, lang, role } = of(one);
    const its = tagOf(lang);
    let like = want?.name && names?.includes(want.name) ? 8 : 0;
    if (tag && family(its) === family(tag)) like += its === tag ? 4 : 2;
    if (like && want?.role && role === want.role) like++;
    if (like > most) [best, most] = [one, like];
  }
  return best;
}
