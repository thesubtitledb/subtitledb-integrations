import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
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

  it('has one caller download a model, and the others wait for the file', async () => {
    const models = await mkdtemp(join(dir, 'models-'));
    const file = join(models, 'ggml-tiny-q8_0.bin');
    const stop = new AbortController();
    let go = () => {};
    const held = new Promise<void>((resolve) => {
      go = resolve;
    });
    const asked = vi.fn(async () => {
      await held;
      await writeFile(file, '');
      throw new Error('cut off');
    });
    vi.stubGlobal('fetch', asked);
    const first = modelFile({ model: 'tiny', models, signal: stop.signal });
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    const second = modelFile({ model: 'tiny', models });
    stop.abort();
    go();
    await expect(first).rejects.toThrow('cut off');
    expect(await second).toBe(file);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it('stops a download at the size of the file that was tested', async () => {
    const models = await mkdtemp(join(dir, 'models-'));
    const chunk = new Uint8Array(1 << 20);
    let sent = 0;
    let stopped = 0;
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          new ReadableStream({
            pull(c) {
              sent += chunk.length;
              if (sent > 3 * 60e6) c.close();
              else c.enqueue(chunk);
            },
            cancel() {
              stopped++;
            },
          }),
        ),
    );
    await expect(modelFile({ model: 'tiny', models })).rejects.toThrow(/larger than the file/);
    expect(stopped).toBe(3);
    expect(await readdir(models)).toEqual([]);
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
