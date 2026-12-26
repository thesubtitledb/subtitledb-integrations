/** What SubBot's worker has in a browser and a thread of Node lacks. Imported before it. */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parentPort } from 'node:worker_threads';

const web = globalThis.fetch;

/** Node's own reads no files, and the engine and the models are files here. */
async function fetchFile(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith('file:')) return web(input, init);
  const path = fileURLToPath(url);
  const { size } = await stat(path);
  return new Response(Readable.toWeb(createReadStream(path)) as ReadableStream, {
    headers: {
      'content-length': String(size),
      'content-type': path.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream',
    },
  });
}

Object.assign(globalThis, {
  self: globalThis,
  fetch: fetchFile,
  postMessage: parentPort?.postMessage.bind(parentPort),
});
