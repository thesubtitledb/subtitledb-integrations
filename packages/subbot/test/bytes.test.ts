import { describe, expect, it, vi } from 'vitest';
import {
  fetchPart,
  fromBytes,
  fromUrl,
  partOnly,
  READS,
  Reader,
  readAll,
} from '../src/audio/bytes.js';

describe('readAll', () => {
  it('reads a few at a time and answers in order', async () => {
    let open = 0;
    let most = 0;
    const items = Array.from({ length: 50 }, (_, i) => i);
    const got = await readAll(items, async (i) => {
      open++;
      most = Math.max(most, open);
      await new Promise((r) => setTimeout(r, (i * 7) % 5));
      open--;
      return i * 2;
    });
    expect(most).toBe(READS);
    expect(got).toEqual(items.map((i) => i * 2));
    expect(await readAll([], async () => 1)).toEqual([]);
  });
});

describe('Reader', () => {
  it('asks only for what it has not read yet', async () => {
    const file = Uint8Array.from({ length: 100 }, (_, i) => i);
    const asked: Array<[number, number]> = [];
    const r = new Reader(
      {
        size: 100,
        read: (a, b) => {
          asked.push([a, b]);
          return fromBytes(file).read(a, b);
        },
      },
      20,
    );
    expect(await r.read(0, 8)).toEqual(file.subarray(0, 8));
    expect(await r.read(8, 60)).toEqual(file.subarray(8, 60));
    expect(await r.read(50, 60)).toEqual(file.subarray(50, 60));
    expect(await r.read(55, 65)).toEqual(file.subarray(55, 65));
    expect(await r.read(90, 120)).toEqual(file.subarray(90));
    expect(asked).toEqual([
      [0, 20],
      [20, 60],
      [60, 80],
      [90, 120],
    ]);
  });
});

describe('partOnly', () => {
  it('refuses a film that is sent whole, and does not load it', async () => {
    const sent = (status: number, size: string) =>
      new Response(new ReadableStream(), { status, headers: { 'content-length': size } });
    await partOnly(sent(206, '2000000000'));
    await partOnly(sent(200, '1000000'));
    const film = sent(200, '2000000000');
    const cancel = vi.spyOn(film.body as ReadableStream, 'cancel');
    await expect(partOnly(film)).rejects.toThrow('answers no byte ranges');
    expect(cancel).toHaveBeenCalled();
  });
});

describe('fetchPart', () => {
  it('asks once more, past the cache, when the browser refuses', async () => {
    const asked: Array<string | undefined> = [];
    const refuses = (times: number) =>
      (async (_u, init) => {
        asked.push(init?.cache);
        if (asked.length <= times) throw new TypeError('Failed to fetch');
        return new Response('part', { status: 206 });
      }) as typeof fetch;
    const headers = { range: 'bytes=0-3' };
    const res = await fetchPart(refuses(1), 'https://example.test/film.mp4', { headers });
    expect(await res.text()).toBe('part');
    expect(asked).toEqual([undefined, 'no-store']);
    asked.length = 0;
    // Broken off half way.
    let n = 0;
    const breaks = (async () => {
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array([1]));
          if (n++) c.close();
          else c.error(new TypeError('network error'));
        },
      });
      return new Response(body, { status: 206 });
    }) as typeof fetch;
    const part = await fetchPart(breaks, 'https://example.test/film.mp4', { headers });
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([1]);
    const lost = fetchPart(refuses(9), 'https://example.test/film.mp4', { headers });
    await expect(lost).rejects.toThrow('Failed to fetch');
    expect(asked).toHaveLength(2);
  });
});

describe('fromUrl', () => {
  it('asks again when the server answers 5xx', async () => {
    let asked = 0;
    const fetchFn = (async () => {
      asked++;
      return asked === 1
        ? new Response('busy', { status: 500 })
        : new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 206,
            headers: { 'content-range': 'bytes 0-3/4000' },
          });
    }) as typeof fetch;
    const src = fromUrl('https://example.test/film.mp4', fetchFn);
    expect([...(await src.read(0, 4))]).toEqual([1, 2, 3, 4]);
    expect(asked).toBe(2);
    expect(src.size).toBe(4000);
  });

  it('asks for the rest when the answer is shorter than the question', async () => {
    const file = Uint8Array.from({ length: 100 }, (_, i) => i);
    const asked: string[] = [];
    const src = fromUrl('https://example.test/film.mp4', (async (_u, init) => {
      const range = new Headers(init?.headers).get('range') ?? '';
      asked.push(range);
      const [a = 0, b = 0] = range.match(/\d+/g)?.map(Number) ?? [];
      return new Response(file.slice(a, Math.min(b + 1, a + 30)), {
        status: 206,
        headers: { 'content-range': `bytes ${a}-${b}/100` },
      });
    }) as typeof fetch);
    expect(await src.read(10, 75)).toEqual(file.slice(10, 75));
    expect(asked).toEqual(['bytes=10-74', 'bytes=40-74', 'bytes=70-74']);
    // Past the end there is nothing more to ask for.
    expect(await src.read(90, 200)).toEqual(file.slice(90));
    expect(asked).toHaveLength(4);
  });

  it('reads the head of a body while the rest of it is still coming', async () => {
    let push!: (n: number) => void;
    let close!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        let at = 0;
        push = (n) => c.enqueue(Uint8Array.from({ length: n }, () => at++ % 256));
        close = () => c.close();
      },
    });
    let asked = 0;
    const fetchFn = (async () => {
      asked++;
      return new Response(body, { status: 200, headers: { 'content-length': '3000' } });
    }) as typeof fetch;
    const src = fromUrl('https://example.test/film.m4a', fetchFn);
    const head = src.read(0, 1000);
    push(1500);
    expect((await head).length).toBe(1000);
    expect(src.size).toBe(3000);
    // A read ahead waits for its own bytes; one past the end gets what there is.
    let far = false;
    const ahead = src.read(2000, 2010).then((b) => {
      far = true;
      return b;
    });
    await new Promise((r) => setTimeout(r, 5));
    expect(far).toBe(false);
    push(1500);
    close();
    expect((await ahead)[0]).toBe(2000 % 256);
    expect((await src.read(2990, 4000)).length).toBe(10);
    expect(asked).toBe(1);
  });

  it('asks past the cache when that has all of a large film for a part of it', async () => {
    const asked: Array<string | undefined> = [];
    const left = vi.fn();
    const film = (hosts: boolean) =>
      fromUrl('https://example.test/film.webm', (async (_: string, init?: RequestInit) => {
        asked.push(init?.cache);
        if (init?.cache && hosts)
          return new Response(new Uint8Array(10), {
            status: 206,
            headers: { 'content-range': 'bytes 0-9/300000000' },
          });
        return new Response(
          new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(10)), cancel: left }),
          {
            status: 200,
            headers: { 'content-length': '300000000' },
          },
        );
      }) as typeof fetch);
    const src = film(true);
    expect((await src.read(0, 10)).length).toBe(10);
    await src.read(100, 110);
    expect(asked).toEqual([undefined, 'no-store', 'no-store']);
    expect(left).toHaveBeenCalledTimes(1);
    expect(src.size).toBe(300000000);
    // A host that has no parts is read as before.
    asked.length = 0;
    expect((await film(false).read(0, 10)).length).toBe(10);
    expect(asked).toEqual([undefined, 'no-store']);
  });

  it('fails a read that a broken download cannot serve, and asks again for the next', async () => {
    let c!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        c = ctl;
      },
    });
    let asked = 0;
    // No length told: the size is not known until the end.
    const src = fromUrl(
      'https://example.test/film.m4a',
      (async () =>
        new Response(asked++ ? new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) : body, {
          status: 200,
        })) as typeof fetch,
    );
    const head = src.read(0, 4);
    c.enqueue(new Uint8Array([1, 2, 3, 4]));
    expect([...(await head)]).toEqual([1, 2, 3, 4]);
    expect(src.size).toBeNull();
    const rest = src.read(4, 8);
    c.error(new Error('connection lost'));
    await expect(rest).rejects.toThrow('connection lost');
    expect([...(await src.read(1, 3))]).toEqual([2, 3]);
    expect(asked).toBe(1);
    // One more download for all who wait for what is past the break.
    const both = await Promise.all([src.read(4, 6), src.read(6, 8)]);
    expect(both.map((b) => [...b])).toEqual([
      [5, 6],
      [7, 8],
    ]);
    expect(asked).toBe(2);
  });

  it('has nothing to give past the end of a file that did not say where it is', async () => {
    const at = (headers: Record<string, string>) =>
      fromUrl(
        'https://example.test/film.mp3',
        (async () => new Response(null, { status: 416, headers })) as typeof fetch,
      );
    const told = at({ 'content-range': 'bytes */900' });
    expect(await told.read(1000, 2000)).toHaveLength(0);
    expect(told.size).toBe(900);
    // The header is one a server has to allow another site to see.
    expect(await at({}).read(1000, 2000)).toHaveLength(0);
  });
});
