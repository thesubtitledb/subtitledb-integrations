/** What SubBot is doing, as the popup lists it: one row per step, with how far it is. */
import { languageLabel, num, t } from './i18n.js';
import type { AiStatus } from './shared.js';

export interface Step {
  state: 'wait' | 'now' | 'done';
  label: string;
  /** How far, at the end of the row. */
  value?: string;
  /** Smaller, under it. */
  more?: string;
  /** The last line that was written down. */
  line?: string;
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
    total && loaded < total
      ? model('now', { more: t('ai.model', mb(loaded), mb(total)), part: loaded / total })
      : model('now', { value: t('ai.engine') });

  switch (s.phase) {
    case 'loading':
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
          ...(s.waits ? { line: '', more: waiting(s.waits) } : {}),
        }),
        {
          ...search,
          ...(s.doing === 'hear' ? {} : { state: 'now' }),
          ...(s.doing === 'check' ? { label: t('step.check') } : {}),
          ...(s.asked ? { value: `${num(s.asked)} / ${num(s.tries)}` } : {}),
        },
      ];
    default:
      return [];
  }
}

const waiting = (w: 'load' | 'play') => t(w === 'play' ? 'ai.why.notStarted' : 'ai.waits');

/** The same in one line, for the bar on the video, and what goes under it. */
export function lineFor(s: AiStatus): { text: string; more: string } {
  if (s.phase === 'syncing')
    return { text: t('sync.auto'), more: s.waits ? waiting(s.waits) : t('ai.listening') };
  const steps = stepsFor(s);
  const at = steps.find((x) => x.state === 'now') ?? steps.find((x) => x.value);
  // A lookup runs while it goes on listening.
  const also = steps.find((x) => x !== at && x.state === 'now');
  return {
    text:
      at?.value === t('ai.engine') ? at.value : [at?.label, at?.value].filter(Boolean).join(' '),
    more:
      (at?.part === undefined || at.value ? also?.label : at.more) || at?.line || at?.more || '',
  };
}

function heard(
  s: { words: number; line: string; language: string | null },
  at: number,
  of: number,
): Partial<Step> {
  const more = [
    ...(s.language ? [languageLabel(s.language)] : []),
    ...(s.words ? [t('step.words', num(s.words))] : []),
  ].join(' · ');
  return {
    value: `${clock(at)} / ${clock(of)}`,
    ...(of > 0 ? { part: Math.min(1, at / of) } : {}),
    ...(more ? { more } : {}),
    ...(s.line ? { line: s.line } : {}),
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
