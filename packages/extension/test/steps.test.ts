import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { useMessages } from '../src/i18n.js';
import type { AiStatus } from '../src/shared.js';
import { lineFor, stepsFor } from '../src/steps.js';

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
    expect(lineFor(s)).toEqual({ text: 'AI model', more: 'Downloading 11 MB of 44 MB' });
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
    expect(lineFor(hearing)).toEqual({
      text: 'Listening 1:05 / 10:00',
      more: 'Said last',
      said: true,
    });
    expect(lineFor({ ...hearing, said: [], doing: 'ask' }).more).toBe('Searching SubtitleDB');
  });

  it('the download while the opening is heard already', () => {
    const s: AiStatus = { ...hearing, words: 0, said: [], model: { loaded: 11e6, total: 44e6 } };
    expect(stepsFor(s).map((x) => x.state)).toEqual(['now', 'now', 'wait']);
    expect(lineFor(s)).toEqual({ text: 'AI model', more: 'Downloading 11 MB of 44 MB' });
  });

  it('that a paused video has to play', () => {
    const none = { ...hearing, said: [] };
    expect(lineFor({ ...none, waits: 'play' }).more).toBe('Press play first');
    expect(lineFor({ ...none, waits: 'load' }).more).toBe('Waiting for the video');
    // What it heard stays.
    expect(lineFor({ ...hearing, waits: 'load' }).more).toBe('Said last');
    expect(stepsFor({ ...hearing, waits: 'load' })[1]?.more).toBe('Waiting for the video');
  });

  it('nothing once it is over', () => {
    for (const phase of ['idle', 'complete', 'unknown'] as const)
      expect(stepsFor({ phase })).toEqual([]);
  });
});
