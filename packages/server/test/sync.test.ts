import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Span } from '../../autosync/src/align.js';
import { linesFor, film as makeUp, srt } from '../../autosync/test/film.js';
import { sync } from '../src/sync.js';
import { dir, engine, makeFilm } from './films.js';

const { speech, duration } = makeUp(30);
const truth = speech.map(([t0, t1], i) => ({ t0, t1, text: `Line ${i + 1}` }));
const lines = linesFor(speech);
const late = (by: number) => srt(lines.map(([a, b]): Span => [a + by, b + by]));
const first = (text: string) => /(\d\d):(\d\d):(\d\d)[,.](\d+)/.exec(text)?.[0];

let film: string;
beforeAll(async () => {
  film = await makeFilm('sync.mka', duration, 'eng');
});

describe('sync', () => {
  it('moves a file that is late, from its text or from its path', async () => {
    const deps = engine({ truth, duration });
    const r = await sync(film, late(7.4), {}, deps);
    expect(r).toMatchObject({ status: 'moved', format: 'srt', rate: 1, encoding: 'utf8' });
    expect(Math.abs(r.offsetMs + 7400)).toBeLessThan(300);
    expect(first(r.text)).not.toBe(first(late(7.4)));
    expect(r.heard).toBeLessThan(duration / 2);
    expect(deps.log.terminated).toBe(deps.log.spawned);
    const path = join(dir, 'late.srt');
    await writeFile(path, late(7.4));
    expect(await sync(film, path, {}, engine({ truth, duration }))).toEqual(r);
  });

  it('leaves one that is on time as it is', async () => {
    const r = await sync(film, late(0), {}, engine({ truth, duration }));
    expect(r).toMatchObject({ status: 'on-time', text: late(0) });
  });

  it('changes nothing but the times of a file in an old character set', async () => {
    const path = join(dir, 'old.srt');
    const old = late(7.4).replaceAll('Line', 'Où étiez-vous');
    await writeFile(path, old, 'latin1');
    const r = await sync(film, path, {}, engine({ truth, duration }));
    expect(r).toMatchObject({ status: 'moved', encoding: 'latin1' });
    const out = join(dir, 'new.srt');
    await writeFile(out, r.text, r.encoding);
    const strip = (s: string) => s.replace(/^\d\d:.*$/gm, '');
    expect(strip(await readFile(out, 'latin1'))).toBe(strip(old));
  });

  it('says so when it cannot tell, and why it failed', async () => {
    const few = await sync(film, srt([[5, 6]]), {}, engine({ truth, duration }));
    expect(few.status).toBe('unsure');
    const none = await sync(film, join(dir, 'nowhere.srt'), {}, engine({ truth, duration }));
    expect(none).toMatchObject({ status: 'failed', text: '' });
    expect(none.error?.message).toMatch(/nowhere\.srt/);
    const noFilm = await sync(join(dir, 'nowhere.mkv'), late(7.4), {}, engine({ truth, duration }));
    expect(noFilm).toMatchObject({ status: 'failed', text: late(7.4) });
  });
});
