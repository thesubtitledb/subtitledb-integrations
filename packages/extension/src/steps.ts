/** What SubBot is doing, as the popup lists it: one row per step, with how far it is. */
import { languageLabel, num, t } from './i18n.js';
import { fullName } from './offers.js';
import type { AiStatus, Said, Written } from './shared.js';
import type { Suggestion } from './titles.js';

export interface Step {
  state: 'wait' | 'now' | 'done';
  label: string;
  /** How far, at the end of the row. */
  value?: string;
  /** Smaller, under it. */
  more?: string;
  /** The lines that were written down. */
  said?: Said[];
  /** 0 to 1. */
  part?: number;
}

/** The steps of a run, or none when nothing runs. */
export function stepsFor(s: AiStatus): Step[] {
  const model = (state: Step['state'], more: Partial<Step> = {}): Step => ({
    state,
    label: t('step.model'),
    ...more,
  });
  const listen = (state: Step['state'], more: Partial<Step> = {}): Step => ({
    state,
    label: t('ai.listening'),
    ...more,
  });
  const search: Step = { state: 'wait', label: t('step.search') };
  const last = s.find ? [search] : [];

  const coming = (loaded: number, total: number) =>
    loaded && loaded < total
      ? model('now', { more: t('ai.model', mb(loaded), mb(total)), part: loaded / total })
      : model('now', { value: t('ai.engine') });

  switch (s.phase) {
    case 'loading':
      if (s.waits && s.step !== 'model')
        return [listen('now', { more: waiting(s.waits) }), ...last];
      if (s.step === 'audio')
        // Naming a film says so once the model is in; SubBot opens the sound beside it.
        return [model(s.find ? 'done' : 'now'), listen('now', { value: t('ai.engine') }), ...last];
      return [
        s.step === 'model' ? coming(s.loaded, s.total) : model('now', { value: t('ai.engine') }),
        listen('wait'),
        ...last,
      ];
    case 'listening':
      return [model('done'), listen('now')];
    case 'paused':
      return [model('done'), listen('wait', { value: t('ai.paused') })];
    case 'live':
      return [model('done'), listen('now', heard(s, s.covered, s.duration))];
    case 'hearing':
      return [
        s.model ? coming(s.model.loaded, s.model.total) : model('done'),
        listen('now', {
          ...heard(s, s.heard, s.limit),
          ...(s.waits ? { more: waiting(s.waits) } : {}),
        }),
        {
          ...search,
          ...(s.doing === 'hear' ? {} : { state: 'now' }),
          ...(s.asked ? { value: `${num(s.asked)} / ${num(s.tries)}` } : {}),
        },
      ];
    default:
      return [];
  }
}

/** For the sound of a player that loads as it plays there is nothing wrong in waiting. */
const waiting = (w: 'load' | 'play' | 'watch') =>
  t(w === 'play' ? 'ai.why.notStarted' : w === 'watch' ? 'sync.watch' : 'ai.waits');

/**
 * The same in one line, for the menu on the video, and what goes under it: the last words that
 * were heard, when there are any.
 */
export function lineFor(s: AiStatus): { text: string; more: string; part?: number } {
  if (s.phase === 'syncing')
    return { text: t('sync.auto'), more: s.waits ? waiting(s.waits) : t('ai.listening') };
  if (s.phase === 'translating') {
    if (s.search) return { text: t('step.search'), more: languageLabel(s.to) };
    const more = languageLabel(s.to);
    if (!s.ready)
      return s.loaded && s.loaded < s.total
        ? { text: t('ai.model', mb(s.loaded), mb(s.total)), more, part: s.loaded / s.total }
        : { text: t('ai.engine'), more };
    const part = s.count ? s.done / s.count : 0;
    return { text: t('tr.doing', num(s.done), num(s.count)), more, part };
  }
  if (s.phase === 'loading' && s.waits && s.step !== 'model')
    return { text: waiting(s.waits), more: '' };
  const steps = stepsFor(s);
  const at = steps.find((x) => x.state === 'now') ?? steps.find((x) => x.value);
  // A lookup runs while it goes on listening.
  const also = steps.find((x) => x !== at && x.state === 'now');
  const text =
    at?.value === t('ai.engine') ? at.value : [at?.label, at?.value].filter(Boolean).join(' ');
  const last = at?.said?.at(-1)?.text;
  const part = at?.part === undefined ? {} : { part: at.part };
  if (last) return { text, more: last, ...part };
  return {
    text,
    ...part,
    more: (at?.part === undefined || at.value ? also?.label : at.more) || at?.more || '',
  };
}

/** Naming found nothing, and the text offers AI transcription: a press on it starts that. */
export const offersAi = (s: AiStatus) => s.phase === 'unknown' && !s.late && !s.offers;

/** What the text asks about: a press on it looks for the one, or lists them. */
export const asksAbout = (s: AiStatus): Suggestion[] =>
  ((s.phase === 'unknown' || s.phase === 'hearing') && s.offers) || [];

/** In words, or ''. */
export const question = ([first, ...more]: Suggestion[]): string =>
  !first ? '' : more.length ? t('find.which') : t('find.ask', fullName(first));

/** Only the show was named, and the text asks for the episode: a press on it lists them. */
export const showOnly = (s: AiStatus): { imdb: string; name: string } | null =>
  s.phase === 'identified' && s.pick && s.title?.hint.seriesImdbId
    ? { imdb: s.title.hint.seriesImdbId, name: s.title.name }
    : null;

/** What the label needs to know beside what runs. */
export interface Around {
  /** The title that was just picked. */
  told: string;
  /** What a run came to is still news. */
  fresh: boolean;
  /** There are lines on the video. */
  lines: boolean;
  /** When the first of them comes, in seconds, until it does. */
  first: number | null;
}

/**
 * The label on the video: one thing at a time, and nothing that counts. What runs, by the name
 * of the button that started it, until its first line is known. Then when that comes.
 */
export function labelFor(
  s: AiStatus,
  a: Around,
): { text: string; busy: boolean; found?: boolean; none?: boolean; asks?: boolean } {
  const is = (text: string, busy = false) => ({ text, busy });
  const first = a.first === null ? '' : t('bar.first', clock(a.first));
  const coming =
    s.phase === 'loading' && s.step === 'model' ? s : s.phase === 'hearing' ? s.model : null;
  switch (s.phase) {
    case 'loading':
    case 'listening':
    case 'live':
    case 'hearing':
      // Nothing of it yet: it may be stored, and be there at once.
      if (coming?.loaded && coming.loaded < coming.total)
        return is(t('ai.model', mb(coming.loaded), mb(coming.total)), true);
      if ((s.phase === 'hearing' || s.phase === 'loading') && s.waits)
        return is(waiting(s.waits), true);
      if (!a.lines && asksAbout(s).length)
        return { text: question(asksAbout(s)), busy: true, asks: true };
      if (s.find)
        return is(s.phase === 'hearing' && s.show ? t('find.show', s.show) : t('find.sound'), true);
      return first ? is(first) : is(t('ai.title'), !a.lines);
    case 'paused':
      return is(t('ai.paused'));
    case 'syncing':
      return is(s.waits ? waiting(s.waits) : t('sync.auto'), true);
    case 'translating':
      return is(t(s.search ? 'step.search' : 'tr.title'), true);
  }
  // Picked by the viewer, in the search or from what was asked.
  if (a.told) return { text: t('find.loaded', a.told), busy: false, found: true };
  // Named by its sound.
  const name = s.phase === 'identified' && (a.fresh || !a.lines) ? s.title?.name : '';
  if (name) {
    const pick = showOnly(s);
    return { text: t(pick ? 'find.pick' : 'find.found', name), busy: false, found: true };
  }
  if (s.phase === 'translated' && a.fresh)
    return { text: t('tr.done', languageLabel(s.to)), busy: false, found: true };
  const asks = question(asksAbout(s));
  if (asks && (a.fresh || !a.lines)) return { text: asks, busy: false, asks: true };
  const over =
    s.phase === 'synced' || s.phase === 'error'
      ? t(s.message)
      : s.phase === 'complete'
        ? t('ai.done')
        : s.phase === 'unknown'
          ? t(s.late ? 'find.late' : 'find.none')
          : '';
  // With a subtitle on, what became of the rest is soon of no interest.
  const news = (a.fresh || !a.lines) && over;
  if (news && s.phase === 'unknown') return { text: news, busy: false, none: true };
  return is(news || first || t('bar.name'));
}

function heard(s: Written, at: number, of: number): Partial<Step> {
  const more = [
    ...(s.language ? [languageLabel(s.language)] : []),
    ...(s.words ? [t('step.words', num(s.words))] : []),
  ].join(' · ');
  return {
    // A broadcast has no end.
    value: of > 0 ? `${clock(at)} / ${clock(of)}` : clock(at),
    ...(of > 0 ? { part: Math.min(1, at / of) } : {}),
    ...(more ? { more } : {}),
    ...(s.said.length ? { said: s.said } : {}),
  };
}

export function clock(s: number): string {
  const total = Math.max(0, Math.round(s));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function mb(bytes: number): string {
  return `${num(Math.round(bytes / 1_000_000))} MB`;
}
