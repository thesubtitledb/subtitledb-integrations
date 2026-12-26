import { rename } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Truth } from '../../subbot/test/fake-workers.js';
import { transcribe } from '../src/transcribe.js';
import { dir, engine, makeFilm } from './films.js';

/** A line of so many words every four seconds. */
const lines = (duration: number, words = 'we were here before'): Truth[] =>
  Array.from({ length: Math.floor(duration / 4) }, (_, i) => ({
    t0: 4 * i + 1,
    t1: 4 * i + 3.5,
    text: `${words} ${i}.`,
  }));
const base = { models: dir, workers: 3 };
const said = (srt: string) => srt.split('\n').filter((l) => /^[a-z]/i.test(l));

let film: string;
beforeAll(async () => {
  film = await makeFilm('film.mka', 120, 'eng', 'eng Commentary', 'spa');
});

describe('transcribe', () => {
  it('writes the film in order, whichever worker is done first', async () => {
    // The second window has a line or two, and is done before the first.
    const truth = lines(120).filter((l) => l.t0 < 15 || l.t0 > 24);
    const deps = engine({ truth, duration: 120, msPerSec: { 'base-q8_0': 10 } });
    const seen: number[] = [];
    const r = await transcribe(film, { ...base, onProgress: (done) => seen.push(done) }, deps);
    expect(r).toMatchObject({ status: 'done', format: 'srt', lang: 'en' });
    expect(said(r.text)).toEqual(truth.map((l) => l.text));
    expect(r.text).toMatch(/^1\n00:00:01,000 --> 00:00:03,500\nwe were here before 0\.\n\n2\n/);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen.at(-1)).toBe(120);
    expect(deps.log.terminated).toBe(deps.log.spawned);
  });

  it('writes VTT, and breaks a long line in two', async () => {
    const truth = lines(120, 'there is somebody at the door, and it is not the first time');
    const r = await transcribe(film, { ...base, format: 'vtt' }, engine({ truth, duration: 120 }));
    expect(r.text).toMatch(/^WEBVTT\n/);
    expect(r.text).toContain('there is somebody at the door,\nand it is not the first time 0.');
  });

  it('listens to the soundtrack in the language that was asked for', async () => {
    const dubs = { commentary: lines(120, 'I shot this'), dub: lines(120, 'ya estuvimos') };
    const r = await transcribe(
      film,
      { ...base, language: 'es' },
      engine({ truth: lines(120), dubs, duration: 120 }),
    );
    expect(r.lang).toBe('es');
    expect(said(r.text)[0]).toBe('ya estuvimos 0.');
  });

  it('knows a language by any code there is for it', async () => {
    for (const [language, code] of Object.entries({ eng: 'en', 'pt-BR': 'pt', es_419: 'es' })) {
      const deps = engine({ truth: lines(120), duration: 120 });
      const r = await transcribe(film, { ...base, language }, deps);
      expect(r.lang).toBe(code);
      expect(new Set(deps.log.windows.map((w) => w.opts.language))).toEqual(new Set([code]));
    }
  });

  it('writes a scene in another language in that language', async () => {
    // The third quarter is in German: thirty times likelier than English, window after window.
    const german = (t: number) => t > 58 && t < 88;
    const deps = engine({
      truth: lines(120),
      duration: 120,
      lang: (t) => (german(t) ? 'de' : 'en'),
    });
    const r = await transcribe(film, base, deps);
    expect(r.lang).toBe('en');
    expect(r.text).not.toContain(' in ');
    expect(deps.log.windows.filter((w) => w.opts.language === 'de').length).toBeGreaterThan(1);
  });

  it('hears what came to nothing again in halves', async () => {
    const truth = lines(120);
    const bad = (_: string, t0: number, t1: number) => t1 - t0 > 10 && t0 < 40 && 'lost';
    const r = await transcribe(film, base, engine({ truth, duration: 120, bad }));
    expect(said(r.text)).toEqual(truth.map((l) => l.text));
  });

  it('goes on where the model broke off', async () => {
    const truth = lines(120);
    const r = await transcribe(film, base, engine({ truth, duration: 120, room: 2 }));
    expect(said(r.text)).toEqual(truth.map((l) => l.text));
  });

  it('tells a film in which nobody speaks from one that failed', async () => {
    const r = await transcribe(film, base, engine({ truth: [], duration: 120 }));
    expect(r).toMatchObject({ status: 'silent', text: '', lang: null });
  });

  it('says so when the English model is given another language', async () => {
    const options = { ...base, model: 'parakeet' } as const;
    const deps = engine({ truth: lines(120), duration: 120, lang: 'de' });
    const r = await transcribe(film, options, deps);
    expect(r.status).toBe('failed');
    expect(r.error?.message).toMatch(/English alone/);
  });

  it('says why a film failed', async () => {
    const deps = engine({ truth: lines(120), duration: 120 });
    const gone = await transcribe(`${dir}/nowhere.mkv`, base, deps);
    expect(gone.status).toBe('failed');
    expect(gone.error?.message).toMatch(/nowhere\.mkv: No such file/);
    const none = await transcribe(film, { ...base, model: 'huge' as 'base' }, deps);
    expect(none.error?.message).toMatch(/no model huge/);
    const wrong = [
      [{ language: '?' }, /no language \?/],
      [{ language: 'de', model: 'parakeet' }, /English alone/],
      [{ workers: Number.NaN }, /workers is NaN/],
    ] as const;
    for (const [options, why] of wrong)
      expect((await transcribe(film, { ...base, ...options }, deps)).error?.message).toMatch(why);
    const killed = engine({ truth: lines(120), duration: 120, killed: 'base-q8_0' });
    expect(await transcribe(film, base, killed)).toMatchObject({ status: 'failed' });
    expect(killed.log.terminated).toBe(killed.log.spawned);
  });

  it('has let go of the film once it answers', async () => {
    const copy = await makeFilm('copy.mka', 120, 'eng');
    await transcribe(copy, base, engine({ truth: lines(120), duration: 120, killed: 'base-q8_0' }));
    await rename(copy, `${dir}/renamed.mka`);
  });

  it('stops when it is told to', async () => {
    const stop = new AbortController();
    const deps = engine({ truth: lines(120), duration: 120, msPerSec: { 'base-q8_0': 50 } });
    const onProgress = () => stop.abort(new Error('enough'));
    const r = transcribe(film, { ...base, signal: stop.signal, onProgress }, deps);
    await expect(r).rejects.toThrow('enough');
    expect(deps.log.terminated).toBe(deps.log.spawned);
  });
});
