import { ORIGIN, openPopup, test } from './fixtures.js';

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
for (const way of ['plain', 'front', 'popup'])
  test(`diag ${way}`, async ({ context }) => {
    test.setTimeout(100_000);
    for (const n of [1, 2]) {
      const page = await context.newPage();
      page.on('console', (m) => console.log('R', way, n, 'console', m.text().slice(0, 200)));
      await page.goto(`${ORIGIN}/player.html?long=700`);
      if (way !== 'plain') await page.bringToFront();
      await page.evaluate(hear);
      for (let i = 0; i < 4; i++) {
        console.log('R', way, n, 'first', await page.evaluate(look));
        await page.waitForTimeout(700);
      }
      if (way === 'popup') {
        await openPopup(context, page.url());
        await page.bringToFront();
      }
      await page.evaluate(() => (globalThis as unknown as { next(s: number): void }).next(1100));
      for (let i = 0; i < 6; i++) {
        console.log('R', way, n, 'second', await page.evaluate(look));
        await page.waitForTimeout(700);
      }
      await page.close();
    }
  });
