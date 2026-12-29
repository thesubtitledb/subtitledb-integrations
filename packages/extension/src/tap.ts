/**
 * In the page's own world, before its scripts: keeps the sound that a player hands its
 * MediaSource, so that it can be listened to without touching the player. It stays in the page's
 * memory, a part of it at most, until source.ts asks for it over a port. Nothing here may throw
 * or change what the page sees.
 */
import type { Piece } from '@subtitledb/subbot/listen';
import { INSIDE } from './film.js';

/** The most bytes kept of a film, and how many of them are its beginning. */
const MOST = 32e6;
const OPENING = 10e6;
/** A start of more bytes than this has some of the film in it. */
const SMALL = 8e3;
/** A broadcast has this many seconds, or no end. Nobody asks for its beginning. */
const ENDLESS = 1e8;

type Data = Extract<Piece, { data: ArrayBuffer }>;
interface Film {
  buffers: number;
  parts: Data[];
  size: number;
  ended: boolean;
  /** Who listens. */
  ears: Set<MessagePort>;
}
export type Answer = { is: 'fed' | 'none' } | { is: 'file'; file: Blob };

const films = new WeakMap<MediaSource, Film>();
const buffers = new WeakMap<
  SourceBuffer,
  { ms: MediaSource; film: Film; id: number; fresh: boolean }
>();
/** What an address stands for. A file is held on to for as long as its address does. */
const made = new Map<string, { deref(): MediaSource | Blob | undefined }>();

const quiet = (fn: () => void) => {
  try {
    fn();
  } catch {
    // The page goes on as if this was not here.
  }
};

const filmOf = (ms: MediaSource): Film => {
  let f = films.get(ms);
  if (!f) {
    f = { buffers: 0, parts: [], size: 0, ended: false, ears: new Set() };
    films.set(ms, f);
  }
  return f;
};

const withSound = (type: string) =>
  /^(audio|video)\/(mp4|webm)/i.test(type) &&
  (/^audio/i.test(type) ||
    !/codecs/i.test(type) ||
    /mp4a|opus|vorbis|flac|\b[ae]c-3|mp3/i.test(type));

/** A start with the description of the tracks, which all the rest needs. */
const isHead = (data: ArrayBuffer) => {
  const b = new Uint8Array(data, 0, Math.min(8, data.byteLength));
  const at4 = String.fromCharCode(...b.subarray(4));
  return at4 === 'ftyp' || at4 === 'moov' || (b[0] === 0x1a && b[1] === 0x45);
};

function keep(film: Film, part: Data, opening: number): void {
  for (const ear of film.ears) ear.postMessage(part);
  film.parts.push(part);
  film.size += part.data.byteLength;
  let before = 0;
  for (let i = 0; film.size > MOST && i < film.parts.length - 1; ) {
    const p = film.parts[i] as Data;
    before += p.data.byteLength;
    const head = isHead(p.data);
    // Some players begin every piece with one, and then the last will do.
    const after = head ? film.parts.filter((x, k) => k > i && x.buffer === p.buffer) : [];
    const more = after.some((x) => isHead(x.data));
    // Nor is one of use that another follows at once, as what was between them is gone.
    const idle = after[0] && isHead(after[0].data);
    if (before <= opening || (head && !idle && !(more && p.data.byteLength > SMALL))) {
      i++;
      continue;
    }
    film.parts.splice(i, 1);
    film.size -= p.data.byteLength;
    const next = film.parts.find((x, k) => k >= i && x.buffer === p.buffer);
    if (next) next.fresh = true;
  }
}

/** Runs `after` once the page's call has gone well. */
function wrap<T extends object, K extends keyof T>(
  on: T,
  name: K,
  after: (self: T, args: unknown[], out: unknown) => void,
): void {
  const was = on[name] as (...a: unknown[]) => unknown;
  const now = {
    [name](this: T, ...args: unknown[]) {
      const out = was.apply(this, args);
      quiet(() => after(this, args, out));
      return out;
    },
  }[name as string] as (...a: unknown[]) => unknown;
  Object.defineProperty(now, 'length', { value: was.length, configurable: true });
  on[name] = now as T[K];
}

quiet(() => {
  wrap(MediaSource.prototype, 'addSourceBuffer', (ms, [type], out) => {
    if (!withSound(String(type))) return;
    const film = filmOf(ms);
    buffers.set(out as SourceBuffer, { ms, film, id: film.buffers++, fresh: true });
  });
  wrap(SourceBuffer.prototype, 'appendBuffer', (sb, [given]) => {
    const b = buffers.get(sb);
    if (!b) return;
    const from = given as ArrayBuffer | ArrayBufferView;
    const data = (
      ArrayBuffer.isView(from)
        ? new Uint8Array(from.buffer, from.byteOffset, from.byteLength).slice().buffer
        : from.slice(0)
    ) as ArrayBuffer;
    const part: Data = { buffer: b.id, data, offset: sb.timestampOffset, fresh: b.fresh };
    b.fresh = false;
    const { mode } = sb;
    // Where the pieces only follow on one another, their place is known when they are in.
    sb.addEventListener(
      'updateend',
      () =>
        quiet(() => {
          if (mode === 'sequence') part.offset = sb.timestampOffset;
          keep(b.film, part, b.ms.duration >= ENDLESS ? 0 : OPENING);
        }),
      { once: true, capture: true },
    );
  });
  for (const name of ['abort', 'changeType'] as const)
    wrap(SourceBuffer.prototype, name, (sb) => {
      const b = buffers.get(sb);
      if (b) b.fresh = true;
    });
  wrap(MediaSource.prototype, 'endOfStream', (ms, [error]) => {
    if (error) return;
    const film = filmOf(ms);
    film.ended = true;
    for (const ear of film.ears) ear.postMessage({ ended: true } satisfies Piece);
  });
  wrap(URL, 'createObjectURL', (_, [o], url) => {
    if (o instanceof MediaSource) made.set(String(url), new WeakRef(o));
    else if (o instanceof Blob) made.set(String(url), { deref: () => o });
  });
  wrap(URL, 'revokeObjectURL', (_, [url]) => {
    const o = made.get(String(url))?.deref();
    // A player lets go of the address as soon as it plays.
    if (o && (!(o instanceof Blob) || /^($|video|audio)/.test(o.type)))
      made.set(String(url), new WeakRef(o));
    else made.delete(String(url));
  });
});

// A video in a component plays unheard of: its events do not leave the shadow root.
quiet(() =>
  wrap(Element.prototype, 'attachShadow', (host, _, root) => {
    const tell = () => quiet(() => host.dispatchEvent(new Event(INSIDE, { composed: true })));
    for (const e of ['loadedmetadata', 'durationchange', 'playing'])
      (root as ShadowRoot).addEventListener(e, tell, true);
  }),
);

addEventListener(
  'message',
  (e) => {
    const d = e.data as { tsdb?: unknown; src?: unknown } | null;
    const [port] = e.ports;
    if (d?.tsdb !== 'sound' || !port || e.source !== window) return;
    e.stopImmediatePropagation();
    const o = made.get(String(d.src))?.deref();
    const say = (a: Answer) => port.postMessage(a);
    if (o instanceof Blob) return say({ is: 'file', file: o });
    const film = o && films.get(o);
    if (!film?.buffers) return say({ is: 'none' });
    port.onmessage = () => {
      for (const p of film.parts) port.postMessage(p);
      if (film.ended) port.postMessage({ ended: true } satisfies Piece);
      film.ears.add(port);
    };
    port.addEventListener('close', () => film.ears.delete(port));
    say({ is: 'fed' });
  },
  true,
);
