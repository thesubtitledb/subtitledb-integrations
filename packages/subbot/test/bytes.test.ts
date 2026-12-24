import { describe, expect, it } from 'vitest';
import { fromUrl, READS, readAll } from '../src/audio/bytes.js';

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
