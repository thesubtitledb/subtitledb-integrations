import { afterAll, beforeAll, expect, it, vi } from 'vitest';

/** tap.ts in a page of stand-ins. */
class SourceBuffer extends EventTarget {
  timestampOffset = 0;
  mode = 'segments';
  appendBuffer(d: unknown) {
    if (d === 'bad') throw new TypeError('no');
    queueMicrotask(() => this.dispatchEvent(new Event('updateend')));
  }
  abort() {}
  changeType(_: string) {}
}
class MediaSource extends EventTarget {
  duration = 600;
  addSourceBuffer(_: string) {
    return new SourceBuffer();
  }
  endOfStream(_?: string) {}
}
type Part = { data: ArrayBuffer; fresh?: boolean };
type Listener = (e: unknown) => void;
const real = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
let heard: Listener;
let sb: SourceBuffer;
/** Held, as a page does: tap.ts does not keep one that is done with. */
let ms: MediaSource;

beforeAll(async () => {
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('SourceBuffer', SourceBuffer);
  vi.stubGlobal('MediaSource', MediaSource);
  vi.stubGlobal(
    'Element',
    class {
      attachShadow(_: unknown) {
        return new EventTarget();
      }
    },
  );
  vi.stubGlobal('addEventListener', (_: string, f: Listener) => {
    heard = f;
  });
  URL.createObjectURL = (_: unknown) => 'blob:film';
  await import('../src/tap.js');
  ms = new MediaSource();
  URL.createObjectURL(ms as never);
  sb = ms.addSourceBuffer('video/mp4; codecs="avc1.4d401f,mp4a.40.2"');
});
afterAll(() => {
  Object.assign(URL, real);
  vi.unstubAllGlobals();
});

const give = async (n: number, head: string, size = 1e6) => {
  for (let i = 0; i < n; i++) {
    const b = new Uint8Array(size);
    b.set(new TextEncoder().encode(head), 4);
    sb.appendBuffer(b);
    await new Promise((ok) => setTimeout(ok, 0));
  }
};
/** What it has, as source.ts would get it. */
const kept = () =>
  new Promise<Part[]>((ok) => {
    const { port1, port2 } = new MessageChannel();
    const got: Part[] = [];
    const all = () => {
      port1.close();
      ok(got);
    };
    let quiet: ReturnType<typeof setTimeout>;
    port1.onmessage = ({ data }) => {
      if ('is' in data) port1.postMessage('go');
      else got.push(data);
      clearTimeout(quiet);
      quiet = setTimeout(all, 300);
    };
    heard({
      data: { tsdb: 'sound', src: 'blob:film' },
      ports: [port2],
      source: globalThis,
      stopImmediatePropagation() {},
    });
  });
const megabytes = (parts: Part[]) => parts.reduce((n, p) => n + p.data.byteLength, 0) / 1e6;

it('looks to the page like what it wraps, and lets its errors through', () => {
  expect(SourceBuffer.prototype.appendBuffer.name).toBe('appendBuffer');
  expect(SourceBuffer.prototype.appendBuffer.length).toBe(1);
  expect(() => sb.appendBuffer('bad')).toThrow(TypeError);
});

it('keeps so much and no more, also where every piece begins with a header', async () => {
  await give(45, 'moof');
  expect(megabytes(await kept())).toBeLessThanOrEqual(32);
  await give(45, 'ftyp');
  expect(megabytes(await kept())).toBeLessThanOrEqual(32);
});

it('keeps the last of a broadcast, and one header for it', async () => {
  const start = (await kept())[0];
  ms.duration = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 50; i++) {
    await give(1, 'ftyp', 700);
    await give(1, 'moof');
  }
  const now = await kept();
  expect(megabytes(now)).toBeLessThanOrEqual(32);
  expect(now[0]?.data.byteLength).not.toBe(start?.data.byteLength);
  // One for each piece that is left, and not for those that went.
  const heads = now.filter((p) => p.data.byteLength === 700).length;
  expect(heads).toBeLessThanOrEqual(now.length - heads + 1);
  ms.duration = 600;
});

it('starts anew where the player goes on in another kind of file', async () => {
  await give(1, 'moof', 100);
  expect((await kept()).at(-1)?.fresh).toBe(false);
  sb.changeType('audio/webm; codecs="opus"');
  await give(1, 'moof', 100);
  expect((await kept()).at(-1)?.fresh).toBe(true);
});
