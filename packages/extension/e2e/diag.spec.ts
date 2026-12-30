import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, firefox } from '@playwright/test';
import { ORIGIN, test } from './fixtures.js';

const look = () => {
  const v = document.querySelector('video') as HTMLVideoElement;
  const b = v.buffered;
  return [
    `t${v.currentTime.toFixed(1)}`,
    `d${v.duration}`,
    `paused=${v.paused}`,
    `rs${v.readyState} ns${v.networkState}`,
    `buf${b.length ? b.end(b.length - 1).toFixed(0) : 0}`,
    document.visibilityState,
    `focus=${document.hasFocus()}`,
    `err=${v.error?.message ?? ''}`,
    (window as unknown as { ev?: string[] }).ev?.splice(0).join(','),
  ].join(' ');
};
const hear = () => {
  const w = window as unknown as { ev: string[] };
  w.ev = [];
  const v = document.querySelector('video') as HTMLVideoElement;
  for (const e of [
    'loadstart',
    'durationchange',
    'play',
    'playing',
    'pause',
    'waiting',
    'stalled',
    'emptied',
    'suspend',
    'abort',
  ])
    v.addEventListener(e, () => w.ev.push(e));
};

const run = async (way: string, context: BrowserContext) => {
  for (const n of [1, 2]) {
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/player.html?long=700`);
    await page.evaluate(hear);
    for (let i = 0; i < 2; i++) {
      await page.waitForTimeout(1000);
      console.log('R', way, n, 'first', await page.evaluate(look));
    }
    await page.evaluate(() => (globalThis as unknown as { next(s: number): void }).next(1100));
    for (let i = 0; i < 3; i++) {
      await page.waitForTimeout(1000);
      console.log('R', way, n, 'second', await page.evaluate(look));
    }
    await page.close();
  }
};
test('diag with', async ({ context }) => run('WITH', context));
const bare = async (prefs: Record<string, string | number | boolean>) =>
  firefox.launchPersistentContext(await mkdtemp(join(tmpdir(), 'tsdb-bare-')), {
    channel: 'moz-firefox',
    ...(process.env.FIREFOX_BIN ? { executablePath: process.env.FIREFOX_BIN } : {}),
    firefoxUserPrefs: { 'media.autoplay.default': 0, ...prefs },
  });
test('diag without', async () => {
  const context = await bare({});
  await run('WITHOUT', context);
  await context.close();
});
test('diag without, own sound', async () => {
  const context = await bare({ 'media.cubeb.sandbox': false });
  await run('WITHOUT-nosandbox', context);
  await context.close();
});
