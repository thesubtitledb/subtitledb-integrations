/** SubBot's workers in threads of Node, and the models they are given. */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { type Transferable, Worker } from 'node:worker_threads';
import {
  AsrWorker,
  MODELS,
  modelUrl,
  type Spawn,
  type WorkerLike,
} from '@subtitledb/subbot/server';
import type { Model, ModelOptions } from './types.js';

/** How a worker is made and where its engine is. Both are beside this file once it is built. */
export interface Deps {
  spawn: Spawn;
  wasmUrl: string;
}

export const HERE: Deps = {
  wasmUrl: new URL('./engine/subbot.wasm', import.meta.url).href,
  spawn: () => {
    const thread = new Worker(new URL('./worker.js', import.meta.url));
    const worker: WorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage: (m, transfer) => thread.postMessage(m, transfer as Transferable[]),
      terminate: () => void thread.terminate(),
    };
    thread.on('message', (data) => worker.onmessage?.({ data }));
    thread.on('error', (e) => worker.onerror?.(e));
    return worker;
  },
};

/** A worker with a model, or without one for the voice detector alone. */
export const start = (
  { spawn, wasmUrl }: Deps,
  onFail: (e: Error) => void,
  model: string | null = null,
): AsrWorker =>
  new AsrWorker(
    spawn,
    // Whatever comes after `#`, it is not taken for a model that comes over a line, in parts.
    { wasmUrl, modelUrl: model && `${pathToFileURL(model)}#`, cacheName: '' },
    () => {},
    onFail,
  );

/** The files that were tested, by their name with SubBot. */
const FILES: Record<Model, { name: string; size: number; sha256: string }> = {
  tiny: {
    name: 'tiny-q8_0',
    size: 43_537_433,
    sha256: 'c2085835d3f50733e2ff6e4b41ae8a2b8d8110461e18821b09a15c40c42d1cca',
  },
  base: {
    name: 'base-q8_0',
    size: 81_768_585,
    sha256: 'c577b9a86e7e048a0b7eada054f4dd79a56bbfa911fbdacf900ac5b567cbb7d9',
  },
  small: {
    name: 'small-q8_0',
    size: 264_464_607,
    sha256: '49c8fb02b65e6049d5fa6c04f81f53b867b5ec9540406812c643f177317f779f',
  },
  parakeet: {
    name: MODELS.best.english as string,
    size: 89_989_600,
    sha256: '486414fd90185a8c8a4ced7c123cfb133ff4f7958426c6b8bd9049946b56b448',
  },
};

const TRIES = 3;

/** Models that are on their way, by the file each will be: who needs the same one waits for it. */
const coming = new Map<string, Promise<void>>();

const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false,
  );

/** This user's folder for what can be downloaded again. */
function cacheFolder(): string {
  const { SUBTITLEDB_MODELS, XDG_CACHE_HOME, LOCALAPPDATA } = process.env;
  if (SUBTITLEDB_MODELS) return SUBTITLEDB_MODELS;
  const caches = process.platform === 'win32' ? LOCALAPPDATA : XDG_CACHE_HOME;
  return join(caches || join(homedir(), '.cache'), 'subtitledb');
}

/** The path of a model on this machine. It is downloaded when it is not there. */
export async function modelFile({
  model = 'base',
  models = cacheFolder(),
  onDownload,
  signal,
}: ModelOptions): Promise<string> {
  const known = Object.hasOwn(FILES, model) && FILES[model];
  if (!known) throw new Error(`no model ${model}: there are ${Object.keys(FILES).join(', ')}`);
  const url = modelUrl(known.name);
  const file = join(models, basename(new URL(url).pathname));
  while (!(await exists(file))) {
    signal?.throwIfAborted();
    const others = coming.get(file);
    // Theirs may be stopped, and then it is up to this one.
    if (others) await others.catch(() => {});
    else {
      const mine = download(url, known, file, { onDownload, signal });
      coming.set(file, mine);
      await mine.finally(() => coming.delete(file));
    }
  }
  return file;
}

async function download(
  url: string,
  known: { size: number; sha256: string },
  file: string,
  { onDownload, signal }: Pick<ModelOptions, 'onDownload' | 'signal'>,
): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  // Under another name until it is whole: another process may be at the same.
  const part = `${file}.${process.pid}.part`;
  for (let tries = 1; ; tries++) {
    try {
      const res = await fetch(url, { signal: signal ?? null });
      if (!res.ok || !res.body) throw new Error(`${url} answered ${res.status}`);
      const hash = createHash('sha256');
      let loaded = 0;
      const count = async function* (body: AsyncIterable<Uint8Array>) {
        for await (const bytes of body) {
          hash.update(bytes);
          loaded += bytes.length;
          if (loaded > known.size)
            throw new Error(`${url} is larger than the file that was tested`);
          onDownload?.(loaded, known.size);
          yield bytes;
        }
      };
      await pipeline(res.body, count, createWriteStream(part));
      if (hash.digest('hex') !== known.sha256)
        throw new Error(`${url} did not come as the file that was tested`);
      return await rename(part, file);
    } catch (e) {
      await rm(part, { force: true });
      if (signal?.aborted || tries === TRIES) throw e;
    }
  }
}
