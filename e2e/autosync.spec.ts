import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import type { SyncResult } from '../packages/core/src/index.js';
import { bundleSubtitle, movieBundle } from '../packages/core/test/fixtures.js';

/**
 * Drives examples/autosync.html: a subtitle file that is seconds off, put in time with the
 * film in a real browser, by the real worker, engine and voice detector.
 *
 * One page for the whole file, so the detector (0.9 MB from HuggingFace) is fetched once. The
 * excerpt is a minute of film with a dozen lines, a hundredth of what a film has to go by,
 * and its own subtitle is a few tenths off: hence the half second.
 */
const PAGE = `http://localhost:${process.env.PORT ?? 4173}`;
const CDN = `http://localhost:${process.env.CDN_PORT ?? 4174}`;
const CORS = { 'access-control-allow-origin': '*' };

type Result = Omit<SyncResult, 'error'> & { error?: string; took: number };
type Window = {
  __autosync: {
    mount(player: string): Promise<void>;
    late(seconds: number): Promise<string>;
    sync(file: unknown): Promise<Result>;
    player(): unknown;
  };
  SubtitleDB: {
    attach(target: unknown, options: object): unknown;
    sync(target: unknown, file: unknown): Promise<SyncResult>;
  };
  synced?: SyncResult;
};

test.describe.configure({ mode: 'serial', timeout: 90_000 });

let context: BrowserContext;
let page: Page;
/** Where the first line stands in the file as it should be, in seconds. */
let first = 0;

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext();
  page = await context.newPage();
  await page.goto(`${PAGE}/autosync.html?cdn=${encodeURIComponent(CDN)}`);
  await page.waitForFunction(() => typeof (window as unknown as Window).SubtitleDB === 'object');
  const right = await late(0);
  const [, m, s] = /00:(\d+):(\d+,\d+) -->/.exec(right) as unknown as string[];
  first = Number(m) * 60 + Number((s as string).replace(',', '.'));
});

test.afterAll(() => context.close());

const late = (seconds: number): Promise<string> =>
  page.evaluate((s) => (window as unknown as Window).__autosync.late(s), seconds);

const mount = (player: string): Promise<void> =>
  page.evaluate((p) => (window as unknown as Window).__autosync.mount(p), player);

/** The film as the viewer has it: auto sync has no business with it. */
const film = () =>
  page.evaluate(() => {
    const v = document.getElementById('player') as HTMLVideoElement;
    return [v.currentTime, v.playbackRate, v.paused, document.querySelectorAll('video').length];
  });

/** Where the first line of the track on the film stands now. */
const onScreen = () =>
  page.evaluate(() => {
    const v = document.getElementById('player') as HTMLVideoElement;
    const t = [...v.textTracks].find((x) => x.mode === 'showing');
    return t?.cues?.[0]?.startTime ?? -1;
  });

for (const player of ['native', 'hlsjs', 'dashjs', 'shaka']) {
  test(`${player}: a file that is 4 s late is moved, the next one without listening`, async () => {
    await mount(player);
    const before = await film();
    const sync = async (seconds: number) =>
      page.evaluate((f) => (window as unknown as Window).__autosync.sync(f), await late(seconds));
    const r = await sync(4);
    console.log(`${player}: ${r.took} ms, ${r.heard} s heard, ${r.offsetMs} ms`);
    expect(r.error ?? '').toBe('');
    expect(r).toMatchObject({ status: 'moved', rate: 1, format: 'vtt', by: 'speech' });
    expect(Math.abs(r.offsetMs + 4000)).toBeLessThan(500);
    await expect.poll(onScreen).toBeCloseTo(first + 4 + r.offsetMs / 1000, 1);
    expect(await film()).toEqual(before);

    const next = await sync(-3);
    expect(next).toMatchObject({ status: 'moved', heard: 0 });
    expect(Math.abs(next.offsetMs - 3000)).toBeLessThan(500);
  });
}

test('sync on attach moves the file that was chosen, in the track that shows it', async () => {
  const text = await late(4);
  await context.route(/\/v1\/.*by-imdb/, (r) =>
    r.fulfill({
      headers: CORS,
      json: movieBundle([bundleSubtitle({ id: 1, language: 'en', format: 'srt' })]),
    }),
  );
  await context.route(/\/get\/1\b/, (r) =>
    r.fulfill({ headers: CORS, contentType: 'text/plain; charset=utf-8', body: text }),
  );
  await mount('native');
  await page.evaluate(() => {
    const w = window as unknown as Window;
    w.synced = undefined;
    w.SubtitleDB.attach(w.__autosync.player(), {
      hint: { imdbId: 'tt1727587' },
      autoSelect: true,
      sync: {
        onSync(r: SyncResult) {
          w.synced = r;
        },
      },
    });
  });
  // On screen as it came, and in time once that is known.
  await expect.poll(onScreen).toBeCloseTo(first + 4, 1);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as Window).synced?.status), {
      timeout: 60_000,
    })
    .toBe('moved');
  await expect.poll(async () => Math.abs((await onScreen()) - first)).toBeLessThan(0.5);
});

test('a track of the page gets the moved lines, and stays as the viewer has it', async () => {
  await mount('native');
  const now = await page.evaluate(
    async (text) => {
      const w = window as unknown as Window;
      const track = document.createElement('track');
      const vtt = `WEBVTT\n\n${text.replace(/(\d),(\d{3})/g, '$1.$2')}`;
      track.src = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
      (document.getElementById('player') as HTMLVideoElement).append(track);
      track.track.mode = 'hidden';
      await new Promise((r) => track.addEventListener('load', r, { once: true }));
      const loaded = new Promise((r) => track.addEventListener('load', r, { once: true }));
      const { status } = await w.SubtitleDB.sync(w.__autosync.player(), track);
      await loaded;
      return { status, mode: track.track.mode, at: track.track.cues?.[0]?.startTime ?? -1 };
    },
    await late(4),
  );
  expect(now).toMatchObject({ status: 'moved', mode: 'hidden' });
  expect(Math.abs(now.at - first)).toBeLessThan(0.5);
});
