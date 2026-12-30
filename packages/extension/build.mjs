#!/usr/bin/env node
/**
 * Builds the browser extension for Chrome and Firefox from one source:
 *
 *   dist/chrome/                      unpacked, for "Load unpacked"
 *   dist/firefox/                     unpacked, for about:debugging
 *   dist/subtitledb-chrome-<v>.zip    what the Chrome Web Store takes
 *   dist/subtitledb-firefox-<v>.xpi   what addons.mozilla.org takes
 *
 * Bundled from the packages' TypeScript sources, as the unit tests read them, so no
 * tsc build has to run first. The zips are byte-for-byte reproducible: fixed order,
 * fixed timestamps, no extra fields.
 *
 *   node build.mjs [chrome|firefox ...]   both when none is named
 */
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(dirname(here));
const { version } = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'));
const targets = process.argv.slice(2).length ? process.argv.slice(2) : ['chrome', 'firefox'];

const pkg = (p) => join(root, 'packages', p);
const ALIAS = {
  '@subtitledb/autosync/beside': pkg('autosync/src/beside.ts'),
  '@subtitledb/autosync/server': pkg('autosync/src/server.ts'),
  '@subtitledb/autosync': pkg('autosync/src/index.ts'),
  '@subtitledb/core/speech': pkg('core/src/speech.ts'),
  '@subtitledb/core': pkg('core/src/index.ts'),
  '@subtitledb/subbot/worker': pkg('subbot/src/asr/worker.ts'),
  '@subtitledb/subbot/listen': pkg('subbot/src/listen.ts'),
  '@subtitledb/subbot/server': pkg('subbot/src/server.ts'),
  '@subtitledb/subbot': pkg('subbot/src/index.ts'),
};

export function manifest(target) {
  const m = {
    manifest_version: 3,
    // From static/_locales, in the browser's language.
    name: '__MSG_appName__',
    short_name: 'SubtitleDB',
    version,
    description: '__MSG_appDescription__',
    default_locale: 'en',
    homepage_url: 'https://api.thesubtitledb.org/docs/integrations',
    icons: { 16: 'icons/16.png', 32: 'icons/32.png', 48: 'icons/48.png', 128: 'icons/128.png' },
    action: {
      default_title: 'SubtitleDB',
      default_popup: 'popup.html',
      default_icon: { 16: 'icons/16.png', 32: 'icons/32.png' },
    },
    permissions: ['scripting', 'storage'],
    // The pages with the videos, and the API and the speech models.
    host_permissions: ['<all_urls>'],
    // The rest is put in by the popup, or by the background script once spot.js has seen a film.
    content_scripts: [
      // Keeps the sound a player is given, for when it is to be listened to. See src/tap.ts.
      {
        matches: ['http://*/*', 'https://*/*'],
        js: ['tap.js'],
        all_frames: true,
        match_about_blank: true,
        run_at: 'document_start',
        world: 'MAIN',
      },
      // Looks for a film, and notes which playlists the page fetches.
      {
        matches: ['http://*/*', 'https://*/*'],
        js: ['spot.js'],
        all_frames: true,
        match_about_blank: true,
        run_at: 'document_start',
      },
    ],
    background:
      target === 'chrome' ? { service_worker: 'background.js' } : { scripts: ['background.js'] },
    // The frame SubBot's workers run in, which the content script puts in the page.
    web_accessible_resources: [{ resources: ['worker.html'], matches: ['<all_urls>'] }],
    // whisper.cpp is WebAssembly, shipped in the package.
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
  };
  if (target === 'chrome') {
    m.minimum_chrome_version = '122';
    // Sets the User-Agent on the extension's own requests to the API; see src/api.ts.
    m.permissions.push('declarativeNetRequestWithHostAccess');
    // On a page that asks this of what it embeds, the frame starts no worker without it.
    // Credentialless, as the posters come without a header of their own.
    m.cross_origin_embedder_policy = { value: 'credentialless' };
  } else {
    // That frame is for Chrome alone: src/carry.ts.
    delete m.web_accessible_resources;
    m.browser_specific_settings = {
      gecko: {
        id: 'browser-extension@thesubtitledb.org',
        strict_min_version: '142.0',
        data_collection_permissions: { required: ['websiteContent', 'searchTerms'] },
      },
    };
  }
  return m;
}

export async function bundle(target, out) {
  const common = {
    bundle: true,
    platform: 'browser',
    target: target === 'chrome' ? 'chrome122' : 'firefox142',
    minify: true,
    legalComments: 'none',
    charset: 'utf8',
    alias: ALIAS,
    define: { __TARGET__: JSON.stringify(target), __VERSION__: JSON.stringify(version) },
    logLevel: 'warning',
  };
  await build({
    ...common,
    format: 'iife',
    entryPoints: {
      tap: join(here, 'src/tap.ts'),
      spot: join(here, 'src/spot.ts'),
      background: join(here, 'src/background.ts'),
      content: join(here, 'src/page.ts'),
      ai: join(here, 'src/ai.ts'),
      popup: join(here, 'src/popup.ts'),
      'worker-host': join(here, 'src/worker-host.ts'),
    },
    outdir: out,
  });
  // A module worker, as the CDN loader builds it, with what it may fetch decided before it runs.
  await build({
    ...common,
    format: 'esm',
    inject: [join(here, 'src/guard.ts')],
    entryPoints: { 'subbot-worker': ALIAS['@subtitledb/subbot/worker'] },
    outdir: out,
  });
  // A classic one: the engine it starts with is a plain script.
  const engine = await readFile(join(here, 'vendor/bergamot-translator.js'), 'utf8');
  await build({
    ...common,
    format: 'iife',
    banner: { js: engine },
    entryPoints: { 'mt-worker': join(here, 'src/mt-worker.ts') },
    outdir: out,
  });
}

async function one(target) {
  const out = join(here, 'dist', target);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await bundle(target, out);
  await cp(join(here, 'static'), out, { recursive: true });
  const engines = pkg('subbot/wasm/dist');
  for (const name of await readdir(engines))
    if (/\.(wasm|bin)$/.test(name)) await cp(join(engines, name), join(out, name));
  const engine = 'bergamot-translator.wasm';
  await cp(join(here, 'vendor', engine), join(out, engine));
  await writeFile(join(out, 'manifest.json'), `${JSON.stringify(manifest(target), null, 2)}\n`);

  for (const f of [
    'content.js',
    'popup.js',
    'ai.js',
    'subbot-worker.js',
    'mt-worker.js',
    'worker-host.js',
  ]) {
    const text = await readFile(join(out, f), 'utf8');
    if (text.length < 200) throw new Error(`${target}/${f} came out empty`);
    // Remotely hosted code is not allowed in either store: nothing may be imported
    // from a URL, and no bare package name may be left for a browser to resolve.
    if (/\bimport\s*\(\s*["'`]https?:/.test(text) || /from\s*["']https?:/.test(text)) {
      throw new Error(`${target}/${f} imports code from a URL`);
    }
    if (text.includes('@subtitledb/')) throw new Error(`${target}/${f} names a bare specifier`);
  }

  const ext = target === 'firefox' ? 'xpi' : 'zip';
  const archive = join(here, 'dist', `subtitledb-${target}-${version}.${ext}`);
  await writeFile(archive, await zip(out));
  console.log(`${target} ${version} -> ${relative(root, archive)}`);
}

/** Every file under dir, sorted, as [path in the zip, absolute path]. */
async function files(dir) {
  const { readdir } = await import('node:fs/promises');
  const out = [];
  const walk = async (d) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push([relative(dir, p).split('\\').join('/'), p]);
    }
  };
  await walk(dir);
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * A plain zip: deflate, 1980-01-01 timestamps, no extra fields. Small enough to write
 * here rather than take a dependency for.
 */
export async function zip(dir) {
  const parts = [];
  const central = [];
  let offset = 0;
  const DOS_DATE = (0 << 9) | (1 << 5) | 1;
  for (const [name, path] of await files(dir)) {
    const data = await readFile(path);
    const packed = deflateRawSync(data, { level: 9 });
    const stored = packed.length >= data.length;
    const body = stored ? data : packed;
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data) >>> 0;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6);
    head.writeUInt16LE(stored ? 0 : 8, 8);
    head.writeUInt16LE(0, 10);
    head.writeUInt16LE(DOS_DATE, 12);
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(body.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    head.writeUInt16LE(0, 28);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(stored ? 0 : 8, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(DOS_DATE, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    parts.push(head, nameBuf, body);
    central.push(cen, nameBuf);
    offset += head.length + nameBuf.length + body.length;
  }
  const cenSize = central.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cenSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...central, end]);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const t of targets) {
    if (t !== 'chrome' && t !== 'firefox') throw new Error(`unknown target ${t}`);
    await one(t);
  }
}
