/** Films that ffmpeg makes and reads, with sound that SubBot's stand-in for the engine knows. */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, vi } from 'vitest';
import { type FakeLog, type FakeOptions, fakeSpawn } from '../../subbot/test/fake-workers.js';
import type { Deps } from '../src/engine.js';

export const run = promisify(execFile);

export const dir = mkdtempSync(join(tmpdir(), 'sdb-server-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// A test starts ffmpeg many times, and a busy machine takes long over that.
vi.setConfig({ testTimeout: 30_000 });

// A model that is there is not downloaded.
for (const name of ['ggml-base-q8_0.bin', 'parakeet-tdt_ctc-110m-Q4_K_M.gguf'])
  writeFileSync(join(dir, name), '');

/** Its soundtracks in turn: the engine's stand-in tells them apart by how loud they are. */
export async function makeFilm(name: string, seconds: number, ...tracks: string[]) {
  const path = join(dir, name);
  const sounds = tracks.flatMap((_, i) => [
    ...['-f', 'lavfi', '-i', `aevalsrc=${1000 + i}/32768:s=16000:d=${seconds}`],
  ]);
  const maps = tracks.flatMap((track, i) => {
    const [lang, title] = track.split(' ');
    return [
      ...['-map', `${i}`, `-metadata:s:a:${i}`, `language=${lang}`],
      ...(title ? [`-metadata:s:a:${i}`, `title=${title}`] : []),
    ];
  });
  const out = ['-c:a', 'flac', '-sample_fmt', 's16', '-disposition:a:0', 'default', path];
  await run('ffmpeg', ['-v', 'error', '-y', ...sounds, ...maps, ...out]);
  return path;
}

export function engine(o: FakeOptions): Deps & { log: FakeLog } {
  const { spawn, log } = fakeSpawn({ msPerSec: { 'base-q8_0': 1, parakeet: 1 }, ...o });
  return { spawn, log, wasmUrl: 'file:///engine/subbot.wasm' };
}
