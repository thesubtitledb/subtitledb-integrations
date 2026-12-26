/** What is published: run as a program, with the real voice detector in real threads. */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, expect, it } from 'vitest';
import type { Span } from '../../autosync/src/align.js';
import { film as makeUp, srt } from '../../autosync/test/film.js';
import { dir, run } from './films.js';

const here = dirname(fileURLToPath(import.meta.url));
const RATE = 16_000;
const dist = join(dir, 'dist');
const cli = (...args: string[]) => run('node', [join(dist, 'cli.js'), ...args]);

beforeAll(async () => {
  await run('node', [join(here, '../build.mjs')], { env: { ...process.env, SERVER_OUT: dist } });
}, 60_000);

it('puts a file in time by a film in which somebody really speaks', async () => {
  const voice = await readFile(join(here, '../../subbot/test/media/sintel-speech.pcm'));
  const { speech, duration } = makeUp(8, 5);
  const pcm = Buffer.alloc(2 * RATE * duration);
  for (const [a, b] of speech) {
    const len = Math.min(voice.length, 2 * Math.round((b - a) * RATE));
    voice.copy(pcm, 2 * Math.round(a * RATE), 0, len);
  }
  const [raw, film, late, out] = ['film.pcm', 'film.wav', 'late.srt', 'on time/film.srt'].map((f) =>
    join(dir, f),
  ) as [string, string, string, string];
  await writeFile(raw, pcm);
  await run('ffmpeg', ['-v', 'error', '-f', 's16le', '-ar', `${RATE}`, '-i', raw, '-y', film]);
  await writeFile(late, srt(speech.map(([a, b]): Span => [a + 9.5, b + 9.5])));
  await mkdir(dirname(out));

  const { stderr } = await cli('sync', film, late, '-o', out);
  const { status, offsetMs } = JSON.parse(stderr);
  expect(status).toBe('moved');
  expect(Math.abs(offsetMs + 9500)).toBeLessThan(300);
  expect(await readFile(out, 'utf8')).toMatch(/^1\n00:00:(19,[6-9]|20,[0-3])/);
});

it('says how it is used, and why it failed', async () => {
  const { stdout } = await cli('--help');
  expect(stdout).toMatch(/subtitledb sync <film> <subtitle>/);
  await expect(cli('sync', 'film.mkv')).rejects.toMatchObject({ code: 2 });
  await expect(cli('identify', 'film.mkv', '--lang')).rejects.toMatchObject({ code: 2 });
  // The name of a file, and no address of a kind that ffmpeg does not know.
  await expect(cli('identify', 'Alien: Romulus.mkv')).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/^subtitledb: Alien: Romulus\.mkv: No such file/),
  });
});

it('needs no other package, and its types name none', async () => {
  const types = await readFile(join(here, '../src/types.ts'), 'utf8');
  expect(types).not.toMatch(/from '/);
  const { dependencies } = JSON.parse(await readFile(join(here, '../package.json'), 'utf8'));
  expect(dependencies).toBeUndefined();
});
