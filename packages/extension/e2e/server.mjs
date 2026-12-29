#!/usr/bin/env node
/**
 * Serves the e2e pages and the Sintel clip SubBot's own tests use, with Range support
 * so the video can seek. Run by both the Chromium and the Firefox suites.
 *
 *   node e2e/server.mjs [port]   default 4180
 */
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOTS = {
  '/media/': join(here, '../../subbot/test/media/'),
  '/': join(here, 'pages/'),
};
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.srt': 'text/plain; charset=utf-8',
};

/** How often each piece of a stream was asked for, by the page that did, for /asked. */
const asked = {};

export function serve(port = 4180) {
  const server = createServer(async (req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    const [prefix, dir] = Object.entries(ROOTS).find(([p]) => path.startsWith(p)) ?? [];
    const rel = normalize(path.slice(prefix.length) || 'index.html');
    if (rel.startsWith('..')) return void res.writeHead(403).end();
    const file = join(dir, rel);
    // An ad that begins and never ends, as a slow one on a page does.
    if (rel === 'endless.html') {
      res.writeHead(200, { 'content-type': TYPES['.html'] });
      return void res.write('<!doctype html><p>ad');
    }
    if (rel === 'asked') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(
        JSON.stringify(asked[new URL(req.url, 'http://x').searchParams.get('by')] ?? {}),
      );
    }
    // A page that wants to know has a name in its address, which the pieces it asks for then have.
    const by = new URL(req.url ?? '/', 'http://x').searchParams.get('by');
    if (by && path.startsWith('/media/')) {
      asked[by] ??= {};
      asked[by][rel] = (asked[by][rel] ?? 0) + 1;
    }
    let size = 0;
    try {
      size = (await stat(file)).size;
    } catch {
      return void res.writeHead(404).end('not found');
    }
    const headers = {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'accept-ranges': 'bytes',
      // As a host of films has it: what a browser has already it does not ask for again.
      'cache-control': by ? 'max-age=600' : 'no-store',
      // SubBot fetches the clip from the page's own origin and from the iframe's.
      'access-control-allow-origin': '*',
      // As on a site whose player shares memory between threads: what it embeds has to agree.
      ...(rel === 'stream.html'
        ? {
            'cross-origin-embedder-policy': 'require-corp',
            'cross-origin-opener-policy': 'same-origin',
          }
        : {}),
    };
    if (by && rel.endsWith('.m3u8')) {
      const text = (await readFile(file, 'utf8')).replace(/\.(m4s|mp4)/g, `.$1?by=${by}`);
      res.writeHead(200, headers);
      return void res.end(text);
    }
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (range) {
      const start = range[1] ? Number(range[1]) : size - Number(range[2]);
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      res.writeHead(206, {
        ...headers,
        'content-range': `bytes ${start}-${end}/${size}`,
        'content-length': end - start + 1,
      });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...headers, 'content-length': size });
    if (req.method === 'HEAD') return void res.end();
    createReadStream(file).pipe(res);
  });
  return new Promise((ok) => server.listen(port, () => ok(server)));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.argv[2] ?? process.env.PORT ?? 4180);
  await serve(port);
  console.log(`e2e pages on http://localhost:${port}/`);
}
