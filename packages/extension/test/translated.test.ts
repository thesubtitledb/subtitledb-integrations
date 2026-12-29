import type { Cue } from '@subtitledb/core';
import type { WorkerLike } from '@subtitledb/subbot';
import { expect, it } from 'vitest';
import { best, type Listed, legs, sameLanguage, targetFrom } from '../src/mt-files.js';
import { joined, partsOf } from '../src/mt-lines.js';
import type { ToMt } from '../src/mt-worker.js';
import { Translated } from '../src/translated.js';

const upper = (text: string) => {
  const p = partsOf(text);
  return joined(
    p,
    p.texts.map((t) => t.toUpperCase()),
  );
};

it('translates each speaker of a line by itself, and a broken sentence as one', () => {
  expect(partsOf('- Who is it?\n- Me.').texts).toEqual(['Who is it?', 'Me.']);
  expect(upper('- Who is it?\n- Me.')).toBe('- WHO IS IT?\n- ME.');
  expect(upper('Who is it?\n- Me.')).toBe('WHO IS IT?\n- ME.');
  expect(partsOf('It was a long\nway home.').texts).toEqual(['It was a long way home.']);
  expect(upper('<i>It was a long\nway home.</i>')).toBe('<i>IT WAS A LONG WAY HOME.</i>');
  expect(upper('{\\an8}<b>Up</b> here')).toBe('UP HERE');
  expect(upper('')).toBe('');
});

it('breaks a long line near its middle', () => {
  expect(upper('one two three four five six seven eight nine ten')).toBe(
    'ONE TWO THREE FOUR FIVE\nSIX SEVEN EIGHT NINE TEN',
  );
});

it('goes through English where neither side is that', () => {
  expect(legs('en', 'es')).toEqual([['en', 'es']]);
  expect(legs('pb', 'en')).toEqual([['pt', 'en']]);
  expect(legs('fr', 'zt')).toEqual([
    ['fr', 'en'],
    ['en', 'zh_hant'],
  ]);
  expect(legs('es', 'ea')).toEqual([]);
  expect(sameLanguage('pt', 'pb')).toBe(true);
});

it('offers the first language that it is not in already', () => {
  expect(targetFrom('en', ['en', undefined, 'en', 'fr'])).toBe('fr');
  expect(targetFrom('es', ['en'])).toBe('en');
  expect(targetFrom('en', ['en'])).toBe('es');
  expect(targetFrom('es', ['es'])).toBe('en');
});

const listed = (releaseStatus: string | null, architecture: string): Listed => ({
  releaseStatus,
  architecture,
  files: { model: { path: 'm' }, lexicalShortlist: { path: 'l' }, vocab: { path: 'v' } },
});

it('takes the model that Firefox itself uses on a computer', () => {
  const pick = (...of: Listed[]) => best(of)?.architecture;
  const older = listed(null, 'tiny');
  expect(pick(older, listed('Release', 'base-memory'), listed('Nightly', 'base'))).toBe(
    'base-memory',
  );
  expect(pick(listed('Release Android', 'base-memory'), listed('Release Desktop', 'base'))).toBe(
    'base',
  );
  expect(pick(older)).toBe('tiny');
  expect(best([listed('Nightly', 'base')])).toBeNull();
  expect(best(undefined)).toBeNull();
});

const cue = (s: number, text: string): Cue => ({ start: s * 1000, end: s * 1000 + 900, text });

function rig(at = 0) {
  const sent: ToMt[] = [];
  const w: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage: (m) => void sent.push(m as ToMt),
    terminate() {},
  };
  const t = new Translated(
    'es',
    () => w,
    () => at,
    () => {},
  );
  const hear = (data: unknown) => w.onmessage?.({ data });
  /** Answers the last question. */
  const reply = () => {
    const m = sent.at(-1) as { id: number; lines: string[] };
    hear({ id: m.id, out: m.lines.map((l) => l.toUpperCase()) });
    return m.lines;
  };
  return { t, sent, hear, reply };
}

it('begins with what is about to be said, and ends with what was', () => {
  const { t, hear, reply } = rig(20_000);
  t.start('en');
  t.feed(Array.from({ length: 30 }, (_, i) => cue(i, `l${i}`)));
  expect(t.lines()).toBeNull();
  hear({ ready: true });
  expect(reply()).toEqual(['l19', 'l20', 'l21', 'l22']);
  expect(t.lines()?.map((c) => c.text)).toEqual(['L19', 'L20', 'L21', 'L22']);
  while (t.state.done < 30) reply();
  expect(t.lines()).toHaveLength(30);
  expect(t.state).toMatchObject({ done: 30, count: 30, ready: true });
});

it('follows lines that are still being written, and keeps one until its next wording is there', () => {
  const { t, sent, hear, reply } = rig();
  t.start('en');
  hear({ ready: true });
  t.feed([cue(1, 'hello')]);
  reply();
  t.feed([cue(1, 'hello you'), cue(3, 'bye')]);
  expect(t.lines()?.map((c) => c.text)).toEqual(['HELLO']);
  expect(reply()).toEqual(['hello you', 'bye']);
  expect(t.lines()?.map((c) => c.text)).toEqual(['HELLO YOU', 'BYE']);
  // The same words are not translated twice.
  const asked = sent.length;
  t.feed([cue(1, 'hello you'), cue(3, 'bye'), cue(5, 'bye')]);
  expect(sent).toHaveLength(asked);
  expect(t.lines()).toHaveLength(3);
});

it('says why it ended', () => {
  const { t, hear } = rig();
  t.start('xx');
  hear({ error: 'tr.no' });
  expect(t.state.error).toBe('tr.no');
  expect(t.lines()).toBeNull();
});
