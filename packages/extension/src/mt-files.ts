/**
 * The models AI translation works with: the ones Firefox translates pages with, from the store
 * Mozilla publishes them in. There is one for each direction from and into English, and any other
 * pair goes through English. They are kept on this device, and nothing that is translated leaves
 * it.
 */

const STORE =
  'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/';
const LIST = `${STORE}db/models.json`;
const CACHE = 'tsdb-translate-v1';

/** Our codes that Mozilla has another name for. */
const NAMES: Record<string, string> = { ze: 'zh', zt: 'zh_hant', pb: 'pt', ea: 'es', no: 'nb' };
const nameOf = (code: string) => NAMES[code] ?? code;

/** Whether there is nothing to translate between them. */
export const sameLanguage = (a: string, b: string): boolean => nameOf(a) === nameOf(b);

/** From where to where, in one step or two. */
export function legs(from: string, to: string): Array<[string, string]> {
  const [f, t] = [nameOf(from), nameOf(to)];
  if (f === t) return [];
  return f === 'en' || t === 'en'
    ? [[f, t]]
    : [
        [f, 'en'],
        ['en', t],
      ];
}

/** One of the models there are for a direction, as the store lists it. */
export interface Listed {
  architecture: string;
  releaseStatus: string | null;
  files: Record<string, { path: string; uncompressedHash?: string }>;
}

/** From the one that is wanted most. The first is as good as the second, and smaller. */
const KINDS = ['base-memory', 'base', 'tiny'];

/** The model of a direction that Firefox itself uses, or an older one where it has none. */
export function best(list: Listed[] = []): Listed | null {
  const rank = (m: Listed) => {
    const status = m.releaseStatus ?? 'Older';
    const kind = KINDS.indexOf(m.architecture);
    if (kind < 0 || !/^(Release|Release Desktop|Older)$/.test(status)) return -1;
    return (status === 'Older' ? 0 : 10) + KINDS.length - kind;
  };
  const known = list.filter((m) => rank(m) >= 0 && m.files.model && m.files.lexicalShortlist);
  return known.sort((x, y) => rank(y) - rank(x))[0] ?? null;
}

/** There is no model for this pair. */
export class NoPair extends Error {}

export interface Model {
  from: string;
  to: string;
  /** How its numbers are stored shows in its name. */
  name: string;
  files: Record<string, ArrayBuffer>;
}

type Leg = [string, string];

async function find(cache: Cache, steps: Leg[]): Promise<Listed[]> {
  const read = async (r: Response) => {
    const { models } = (await r.json()) as { models: Record<string, Listed[]> };
    return steps.map(([f, t]) => best(models[`${f}-${t}`]));
  };
  const here = async (m: Listed | null) =>
    m && all(Object.values(m.files).map((f) => cache.match(STORE + f.path)));
  const had = await cache.match(LIST);
  const old = had ? await read(had) : [];
  // What is here goes on being used, without asking anybody.
  if (old.length && (await all(old.map(here)))) return old as Listed[];
  const got = await fetch(LIST);
  if (!got.ok) throw new Error(`the list of models answered ${got.status}`);
  const now = await read(got.clone());
  if (now.includes(null)) throw new NoPair(steps.join(' '));
  await cache.put(LIST, got);
  return now as Listed[];
}

const all = async (found: Array<Promise<unknown>>) => (await Promise.all(found)).every(Boolean);

const hex = (b: ArrayBuffer) =>
  [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');

const unpacked = (bytes: Blob) =>
  new Response(bytes.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();

/** Tells how much of a file is in, of how much. */
type On = (loaded: number, total: number) => void;

/** One file, downloaded once whoever wants it first. */
function file(cache: Cache, path: string, hash: string | undefined, on: On): Promise<ArrayBuffer> {
  const url = STORE + path;
  return navigator.locks.request(url, async () => {
    const had = await cache.match(url);
    if (had) {
      const packed = await had.blob();
      on(packed.size, packed.size);
      return unpacked(packed);
    }
    const got = await fetch(url);
    if (!got.ok || !got.body) throw new Error(`the model answered ${got.status}`);
    const total = Number(got.headers.get('content-length')) || 0;
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let loaded = 0;
    const reader = got.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded += value.byteLength;
      on(loaded, Math.max(loaded, total));
    }
    const packed = new Blob(parts);
    const bytes = await unpacked(packed);
    if (hash && hex(await crypto.subtle.digest('SHA-256', bytes)) !== hash)
      throw new Error('the model came damaged');
    await cache.put(url, new Response(packed));
    return bytes;
  });
}

/** All that is needed to translate from one language into another. */
export async function modelsFor(from: string, to: string, on: On = () => {}): Promise<Model[]> {
  const cache = await caches.open(CACHE);
  const steps = legs(from, to);
  const found = await find(cache, steps);
  const wanted = found.reduce((n, m) => n + Object.keys(m.files).length, 0);
  const far = new Map<string, [number, number]>();
  const get = async ([kind, f]: [string, Listed['files'][string]]) => {
    const bytes = await file(cache, f.path, f.uncompressedHash, (...now) => {
      far.set(f.path, now);
      // The whole is known once each has begun.
      if (far.size < wanted) return;
      const sum = (i: 0 | 1) => [...far.values()].reduce((n, x) => n + x[i], 0);
      on(sum(0), sum(1));
    });
    return [kind, bytes] as const;
  };
  return Promise.all(
    steps.map(async ([f, t], i) => {
      const { files } = found[i] as Listed;
      const got = await Promise.all(Object.entries(files).map(get));
      return { from: f, to: t, name: files.model?.path ?? '', files: Object.fromEntries(got) };
    }),
  );
}

/** What is offered to translate into: the first of these that it is not in already. */
export const targetFrom = (from: string, wanted: unknown[]): string =>
  [...wanted, 'es', 'en'].find(
    (c): c is string => typeof c === 'string' && c !== '' && !sameLanguage(c, from),
  ) ?? 'en';
