import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** What a run was given, and how the test ends it. */
interface Run {
  draw(cues: unknown[]): void;
  done(): void;
  fail(e: unknown): void;
}
const h = vi.hoisted(() => ({ runs: [] as unknown[], drawn: [] as unknown[] }));
vi.mock('../src/overlay.js', () => ({
  Overlay: class {
    language = '';
    constructor(
      readonly video: unknown,
      public cues: unknown[],
    ) {
      h.drawn = cues;
    }
    setCues(cues: unknown[]) {
      this.cues = cues;
      h.drawn = cues;
    }
    here = () => true;
    setBar() {}
    setStatus() {}
    setSecond() {}
    setOffset() {}
    setHidden() {}
    setStyle() {}
    setDual() {}
    setRemoveHi() {}
    peek() {}
    destroy() {}
  },
}));
vi.mock('../src/source.js', () => ({ sourceOf: async () => ({ feed: null, asPlayed: false }) }));
vi.mock('@subtitledb/subbot', async (real) => ({
  ...(await real<object>()),
  runTranscription: (
    t: { signal?: AbortSignal; config: { onState?(s: unknown): void } },
    deps: { draw(cues: unknown[]): void },
  ) =>
    new Promise((ok, no) => {
      t.signal?.addEventListener('abort', () => no(new DOMException('', 'AbortError')));
      h.runs.push({
        draw: deps.draw,
        done: () => ok({ text: 'WEBVTT\n', format: 'vtt' }),
        fail(error: unknown) {
          t.config.onState?.({ state: 'error', error });
          no(error);
        },
      });
    }),
}));

class Video extends EventTarget {
  isConnected = true;
  paused = false;
  currentTime = 0;
  duration = 5400;
  mediaKeys = null;
  srcObject = null;
  src = '';
  currentSrc = 'blob:film';
  getBoundingClientRect = () => ({ width: 900, height: 500 });
}
const video = new Video();

beforeEach(() => {
  const none = { getItem: () => null, setItem() {} };
  const page = Object.assign(new EventTarget(), {
    title: 'Film',
    querySelectorAll: () => [video],
    createTreeWalker: () => ({ nextNode: () => null }),
  });
  for (const [name, value] of Object.entries({
    HTMLVideoElement: Video,
    Element: class {},
    NodeFilter: { SHOW_ELEMENT: 1 },
    location: { pathname: '/w', search: '', hostname: 'x', href: 'https://x/w' },
    sessionStorage: none,
    innerWidth: 1200,
    window: { top: 1 },
    document: page,
    chrome: {
      runtime: { getURL: (p: string) => `chrome-extension://abc/${p}` },
      storage: {
        sync: { get: async () => ({}), set: async () => {} },
        onChanged: { addListener() {} },
      },
    },
  }))
    vi.stubGlobal(name, value);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const LINES = [
  { start: 10, end: 12, text: 'one', tier: 'live' },
  { start: 20, end: 22, text: 'two', tier: 'live' },
];

it('tells how a run ended, and keeps its lines', async () => {
  await import('../src/content.js');
  await import('../src/ai.js');
  const page = globalThis.__tsdb;
  const ai = globalThis.__tsdbAi;
  if (!page || !ai) throw new Error('not there');
  const say = {
    locale: 'en',
    words: {},
    languages: ['en'],
    quality: 'fast',
    spoken: 'en',
  } as const;
  page.film(say as never);
  const vid = page.scan().videos[0]?.vid ?? 0;
  const begin = async () => {
    const before = h.runs.length;
    ai.start({ ...say, vid } as never);
    await vi.waitFor(() => expect(h.runs.length).toBe(before + 1));
    const run = h.runs.at(-1) as Run;
    run.draw(LINES);
    return run;
  };

  (await begin()).done();
  await vi.waitFor(() => expect(ai.status().phase).toBe('complete'));
  expect(h.drawn).toHaveLength(2);

  (await begin()).fail(Object.assign(new Error('gone'), { code: 'audio_unreadable' }));
  await vi.waitFor(() => expect(ai.status().phase).toBe('error'));
  expect(h.drawn).toHaveLength(2);

  await begin();
  await ai.finish();
  expect(ai.status().phase).toBe('idle');
  expect(h.drawn).toHaveLength(2);
  expect(page.scan().loaded).toBeTruthy();
});
