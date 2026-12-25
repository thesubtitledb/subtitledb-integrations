/** Auto sync through the loader: fetched when a file is to be compared, and not before. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const FIXTURES = new URL('./fixtures/', import.meta.url).href;
const video = { tagName: 'VIDEO', className: '', addEventListener() {}, parentElement: null };

beforeEach(() => {
  vi.resetModules();
  Reflect.deleteProperty(globalThis, '__subtitledb__');
});

async function fresh() {
  (await import('../src/base.js')).setBasePath(FIXTURES);
  const autosync = await import('./fixtures/autosync.mjs');
  const engine = await import('./fixtures/engine.mjs');
  autosync.calls.length = 0;
  engine.calls.length = 0;
  return { autosync, engine };
}

const deps = {
  workerUrl: `${FIXTURES}subbot-worker.mjs`,
  wasmUrl: `${FIXTURES}subbot.wasm`,
};

describe('auto sync through the loader', () => {
  it('compares a file of the page with the film in a player or an element', async () => {
    const { autosync } = await fresh();
    const { sync } = await import('../src/sync.js');
    const config = { source: 'https://x.test/s' };
    const result = await sync(video, 'https://x.test/a.srt', config);
    expect(result).toMatchObject({ status: 'moved', text: 'one of the page' });
    const player = { player: true };
    const media = expect.objectContaining({ tagName: 'VIDEO' });
    await sync(player, 'https://x.test/a.srt');
    expect(autosync.calls).toEqual([
      { req: { media: video, player: video, file: 'https://x.test/a.srt', config }, deps },
      { req: { media, player, file: 'https://x.test/a.srt', config: {} }, deps },
    ]);
  });

  it('asks for what its chunk needs along with it, not after it', async () => {
    await fresh();
    const asked: unknown[] = [];
    vi.stubGlobal('document', {
      createElement: () => ({}),
      querySelector: () => ({ nonce: 'abc' }),
      head: { append: (link: unknown) => asked.push(link) },
    });
    const { sync } = await import('../src/sync.js');
    await sync(video, 'https://x.test/a.srt');
    vi.unstubAllGlobals();
    const link = { rel: 'modulepreload', nonce: 'abc' };
    expect(asked).toEqual([
      { ...link, href: `${FIXTURES}core.mjs` },
      { ...link, href: `${FIXTURES}subbot-worker.mjs` },
    ]);
  });

  it('is wired into attach, and nothing of it is fetched until it is used', async () => {
    const { autosync, engine } = await fresh();
    const { attach } = await import('../src/attach.js');
    await attach(video as never, { sync: true }).ready;
    const { syncer } = engine.calls[0].options;
    expect(autosync.calls).toEqual([]);
    expect(await syncer({ text: 'a' })).toMatchObject({ text: 'one of ours' });
    expect(autosync.calls).toEqual([{ req: { text: 'a' }, deps }]);
  });
});
