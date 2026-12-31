import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { useMessages } from '../src/i18n.js';
import type { AiStatus } from '../src/shared.js';
import { labelFor, lineFor, showOnly, stepsFor } from '../src/steps.js';

beforeAll(() =>
  useMessages(
    'en',
    JSON.parse(readFileSync(new URL('../static/locales/en.json', import.meta.url), 'utf8')),
  ),
);

const hearing: AiStatus = {
  phase: 'hearing',
  find: true,
  heard: 65,
  limit: 600,
  asked: 1,
  tries: 4,
  doing: 'hear',
  words: 48,
  said: [
    { at: 50, text: 'Said first' },
    { at: 61, text: 'Said last' },
  ],
  language: 'en',
};

describe('what is shown of a run', () => {
  it('the show before its episode is known, and then asks for that', () => {
    const none = { told: '', fresh: false, lines: false, first: null };
    expect(labelFor({ ...hearing, show: 'A show' } as AiStatus, none)).toEqual({
      text: 'Found: A show. Finding the episode',
      busy: true,
    });
    const title = { name: 'A show', hint: { title: 'A show', seriesImdbId: 'tt0182576' } };
    const s: AiStatus = { phase: 'identified', find: true, title, pick: true };
    expect(labelFor(s, none)).toEqual({
      text: 'Found: A show. Pick the episode',
      busy: false,
      found: true,
    });
    expect(showOnly(s)).toEqual({ imdb: 'tt0182576', name: 'A show' });
    expect(showOnly({ ...s, pick: false })).toBeNull();
  });

  it('the download, how far it is, and what comes after it', () => {
    const s: AiStatus = {
      phase: 'loading',
      step: 'model',
      loaded: 11e6,
      total: 44e6,
      quality: 'fast',
      find: true,
    };
    expect(stepsFor(s)).toEqual([
      { state: 'now', label: 'AI model', more: 'Downloading 11 MB of 44 MB', part: 0.25 },
      { state: 'wait', label: 'Listening' },
      { state: 'wait', label: 'Searching SubtitleDB' },
    ]);
    expect(lineFor(s)).toMatchObject({ text: 'AI model', more: 'Downloading 11 MB of 44 MB' });
  });

  it('of a broadcast how long it has listened, without an end', () => {
    const s: AiStatus = {
      phase: 'live',
      covered: 83,
      duration: 0,
      language: null,
      words: 0,
      said: [],
    };
    expect(stepsFor(s)[1]).toEqual({ state: 'now', label: 'Listening', value: '1:23' });
    expect(lineFor(s).text).toBe('Listening 1:23');
    expect(labelFor(s, { told: '', fresh: false, lines: true, first: null }).text).toBe(
      'AI transcription',
    );
  });

  it('how far it has listened, the words, the last line and the lookups', () => {
    expect(stepsFor(hearing)).toEqual([
      { state: 'done', label: 'AI model' },
      {
        state: 'now',
        label: 'Listening',
        value: '1:05 / 10:00',
        part: 65 / 600,
        more: 'English · Words: 48',
        said: hearing.said,
      },
      { state: 'wait', label: 'Searching SubtitleDB', value: '1 / 4' },
    ]);
    expect(lineFor(hearing)).toMatchObject({
      text: 'Listening 1:05 / 10:00',
      more: 'Said last',
    });
    expect(lineFor({ ...hearing, said: [], doing: 'ask' }).more).toBe('Searching SubtitleDB');
  });

  it('the download while the opening is heard already', () => {
    const s: AiStatus = { ...hearing, words: 0, said: [], model: { loaded: 11e6, total: 44e6 } };
    expect(stepsFor(s).map((x) => x.state)).toEqual(['now', 'now', 'wait']);
    expect(lineFor(s)).toMatchObject({ text: 'AI model', more: 'Downloading 11 MB of 44 MB' });
  });

  it('that a paused video has to play', () => {
    const none = { ...hearing, said: [] };
    expect(lineFor({ ...none, waits: 'play' }).more).toBe('Press play to start');
    // Pressed before the player had loaded anything.
    const early = {
      phase: 'loading',
      step: 'engine',
      loaded: 0,
      total: 9,
      quality: 'fast',
    } as const;
    expect(lineFor({ ...early, waits: 'play' }).text).toBe('Press play to start');
    expect(lineFor({ ...none, waits: 'load' }).more).toBe('Waiting for the video to load');
    // What it heard stays.
    expect(lineFor({ ...hearing, waits: 'load' }).more).toBe('Said last');
    expect(lineFor({ phase: 'syncing', waits: 'watch' }).more).toBe('Listening while you watch');
    expect(stepsFor({ ...hearing, waits: 'load' })[1]?.more).toBe('Waiting for the video to load');
  });

  it('nothing once it is over', () => {
    for (const phase of ['idle', 'complete', 'unknown'] as const)
      expect(stepsFor({ phase })).toEqual([]);
  });
});

describe('the label on the video', () => {
  const none = { told: '', fresh: false, lines: false, first: null };
  const live: AiStatus = {
    phase: 'live',
    covered: 42,
    duration: 5439,
    words: 9,
    said: [{ at: 29, text: 'There is a machine' }],
    language: 'en',
  };
  const says = (s: AiStatus, a = {}) => labelFor(s, { ...none, ...a });

  it('names what runs, and counts nothing but a download', () => {
    const load = { phase: 'loading', loaded: 0, total: 0, quality: 'fast' } as const;
    const writes = { text: 'AI transcription', busy: true };
    expect(says({ ...load, step: 'engine' })).toEqual(writes);
    expect(says({ ...load, step: 'audio' })).toEqual(writes);
    expect(says({ phase: 'listening' })).toEqual(writes);
    expect(says(live)).toEqual(writes);
    expect(says({ ...load, step: 'model', loaded: 11e6, total: 44e6 }).text).toBe(
      'Downloading 11 MB of 44 MB',
    );
    // The same words all the way, also while it looks something up.
    for (const doing of ['hear', 'ask'] as const)
      expect(says({ ...hearing, doing })).toEqual({ text: 'Auto identify video', busy: true });
    expect(says({ ...hearing, waits: 'play' }).text).toBe('Press play to start');
    expect(says({ phase: 'syncing' }).text).toBe('Auto sync');
  });

  it('says when the first line comes, and then that it is at work', () => {
    expect(says(live, { lines: true, first: 29 })).toEqual({
      text: 'First line at 0:29',
      busy: false,
    });
    expect(says(live, { lines: true })).toEqual({ text: 'AI transcription', busy: false });
    expect(says({ phase: 'idle' }, { lines: true, first: 107 }).text).toBe('First line at 1:47');
  });

  it('tells what came of it, and with a subtitle on only for a moment', () => {
    const named: AiStatus = { phase: 'identified', title: { name: 'Sintel', hint: {} } };
    expect(says(named, { fresh: true, lines: true, first: 107 })).toEqual({
      text: 'Found: Sintel',
      busy: false,
      found: true,
    });
    expect(says(named, { lines: true, first: 107 }).text).toBe('First line at 1:47');
    expect(says(named, { lines: true }).text).toBe('Subtitles');
    expect(says({ phase: 'unknown' })).toEqual({
      text: 'Nothing found. Try AI transcription?',
      busy: false,
      none: true,
    });
    expect(says({ phase: 'idle' }, { told: 'Sintel', lines: true }).text).toBe('Found: Sintel');
    expect(says({ phase: 'idle' })).toEqual({ text: 'Subtitles', busy: false });
  });
});
