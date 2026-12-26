import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { modelFile } from '../src/engine.js';
import { dir } from './films.js';

afterEach(() => vi.unstubAllGlobals());

describe('modelFile', () => {
  it('uses a file that is there', async () => {
    vi.stubGlobal('fetch', () => {
      throw new Error('nobody asked');
    });
    expect(await modelFile({ models: dir })).toBe(join(dir, 'ggml-base-q8_0.bin'));
  });

  it('keeps nothing that is not the file that was tested', async () => {
    const models = await mkdtemp(join(dir, 'models-'));
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return new Response('<html>');
    });
    await expect(modelFile({ model: 'tiny', models })).rejects.toThrow(/not come as the file/);
    expect(urls).toEqual(Array(3).fill(expect.stringMatching(/^https:.*\/ggml-tiny-q8_0\.bin$/)));
    expect(await readdir(models)).toEqual([]);
  });
});

it('names the same files as the readme', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  for (const name of ['tiny', 'base', 'small', 'parakeet']) expect(readme).toContain(`\`${name}\``);
});
