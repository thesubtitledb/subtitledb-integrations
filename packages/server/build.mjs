#!/usr/bin/env node
/**
 * Builds what is published: two bundles that need no other package, for a program and for the
 * command line, the worker that both start, and SubBot's engine beside them.
 */
import { cp, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const packages = dirname(here);
// SERVER_OUT lets the build test write somewhere disposable.
const out = process.env.SERVER_OUT ? resolve(process.env.SERVER_OUT) : join(here, 'dist');
const engine = join(out, 'engine');

const { metafile } = await build({
  entryPoints: ['index', 'cli', 'worker'].map((name) => join(here, `src/${name}.ts`)),
  outdir: out,
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  charset: 'utf8',
  legalComments: 'none',
  metafile: true,
});

for (const [file, { imports }] of Object.entries(metafile.outputs)) {
  const foreign = imports.find((i) => i.external && !i.path.startsWith('node:'));
  if (foreign) throw new Error(`${file} still needs ${foreign.path}`);
}

await rm(engine, { recursive: true, force: true });
await mkdir(engine, { recursive: true });
const wasm = join(packages, 'subbot/wasm/dist');
for (const name of await readdir(wasm))
  if (/\.(wasm|bin)$/.test(name)) await cp(join(wasm, name), join(engine, name));

const { version } = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'));
for (const [file, { bytes }] of Object.entries(metafile.outputs)) console.log(bytes, file);
console.log(`@subtitledb/server ${version}`);
