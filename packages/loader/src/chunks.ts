/**
 * Fetching the halves of the integration, once each.
 *
 * The specifier is built at runtime from the base and a name stamped in at build
 * time. It has to be: a literal would be resolved and rewritten by whatever bundler a
 * host page runs, and a page that bundles this loader would then look for our chunks
 * inside its own output. Building the string here also means esbuild leaves the
 * `import()` alone rather than inlining the graph, which is the whole point.
 *
 * `latest/` and `v/x.y.z/` both stamp an exact version into the base, so a loader
 * never pairs itself with chunks from a different release. That is the failure this
 * layout exists to prevent: two versions of the bindings on one page share neither of
 * the module-level WeakMaps they rely on.
 */
import { basePath } from './base.js';

/** Filled in by build.mjs with the content-hashed names esbuild actually emitted. */
declare const __SDB_CHUNKS__: Record<ChunkName, string>;
/** The files each of them needs before it can run. */
declare const __SDB_ALONG__: Record<ChunkName, string[]>;

export type ChunkName = 'engine' | 'players' | 'subbot' | 'subbot-worker' | 'autosync' | 'debug';

type Engine = typeof import('./chunks/engine.js');
type Players = typeof import('@subtitledb/players');
type Subbot = typeof import('./chunks/subbot.js');
type Autosync = typeof import('./chunks/autosync.js');
type Debug = typeof import('./chunks/debug.js');

interface Loaded {
  engine: Engine;
  players: Players;
  // Pulled when the transcription row is offered, or at the attach where that is sure.
  subbot: Subbot;
  // Never imported from here: the engine chunk spawns it as a worker by URL. Named so
  // the loader can hand that URL over.
  'subbot-worker': never;
  // Pulled when a subtitle file is to be compared with the film.
  autosync: Autosync;
  // Only with a debugger key, and in parallel with whichever of the first two the
  // attach needs. Like transcribe it shares no runtime code with the others.
  debug: Debug;
}

const inFlight = new Map<ChunkName, Promise<unknown>>();

/**
 * Memoises the promise rather than the module, so two attaches in the same tick
 * share one request instead of racing two.
 */
export function chunk<N extends ChunkName>(name: N, moduleUrl?: string): Promise<Loaded[N]> {
  const held = inFlight.get(name);
  if (held) return held as Promise<Loaded[N]>;

  const base = basePath(moduleUrl);
  const url = base + __SDB_CHUNKS__[name];
  // Asked for now, not once this one is here and names them. A worker has no such links.
  for (const file of globalThis.document?.head ? __SDB_ALONG__[name] : []) {
    const link = document.createElement('link');
    link.rel = 'modulepreload';
    link.href = base + file;
    // A page that allows scripts by nonce alone refuses a link without it, and reports it.
    link.nonce = document.querySelector<HTMLElement>('script[nonce]')?.nonce ?? '';
    document.head.append(link);
  }
  const load = import(/* @vite-ignore */ url).catch((cause: unknown) => {
    // A 404 here arrives as a module parse error, because the thing that came back
    // was a 404 page and it was HTML. Saying what was asked for is the difference
    // between a five minute fix and an afternoon.
    inFlight.delete(name);
    throw new Error(
      `SubtitleDB could not load ${url}. ` +
        'Check that the loader and its chunks are served from the same directory, ' +
        'or set SubtitleDB.setBasePath("https://.../") if they are not.',
      { cause },
    );
  });
  inFlight.set(name, load);
  return load as Promise<Loaded[N]>;
}

/** Test seam. Nothing in the shipped path calls this. */
export function resetChunks(): void {
  inFlight.clear();
}
