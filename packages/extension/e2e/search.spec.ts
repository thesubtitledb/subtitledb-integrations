import type { Page } from '@playwright/test';
import {
  barButton,
  barButtons,
  barShown,
  cuesOn,
  expect,
  named,
  showing,
  test,
} from './fixtures.js';

/** The search on the video, against the real API like the popup's own tests. */

const over = async (page: Page) => {
  await page.bringToFront();
  await page.mouse.move(300, 200);
  await page.mouse.move(310, 210);
};
/** The page's own first script notes each key it hears of, from the earliest place there is. */
const spy = (page: Page) =>
  page.route('**/plain.html', async (r) => {
    const got = await r.fetch();
    const listen = `<head><script>for (const e of ['keydown', 'keypress', 'keyup'])
      window.addEventListener(e, (k) => {
        const d = document.documentElement.dataset;
        d.heard = (d.heard ?? '') + k.key;
      }, true);</script>`;
    await r.fulfill({ response: got, body: (await got.text()).replace('<head>', listen) });
  });
const heard = (page: Page) => page.evaluate(() => document.documentElement.dataset.heard ?? '');

test('a film found in the bar goes on the video, and the player hears no key', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await spy(page);
  await page.reload();
  await popup.reload();
  await expect(popup.locator('#boot')).toBeHidden({ timeout: 20_000 });
  await over(page);
  await expect.poll(() => barButtons(page)).toContain('Search');
  await barButton(page, 'Search');
  // It begins with what the page calls the video.
  await expect.poll(() => named(page, 'option'), { timeout: 20_000 }).not.toEqual([]);
  expect((await named(page, 'option')).join()).toContain('Sintel');

  await page.keyboard.type('sintel 2010', { delay: 20 });
  await page.waitForTimeout(400);
  await expect.poll(() => named(page, 'option'), { timeout: 20_000 }).not.toEqual([]);
  expect(await heard(page)).toBe('');
  // It stays for as long as it is used, without the mouse.
  await page.waitForTimeout(3500);
  expect(await named(page, 'option')).not.toEqual([]);
  await page.keyboard.press('Enter');

  await expect
    .poll(async () => (await cuesOn(popup)).length, { timeout: 20_000 })
    .toBeGreaterThan(5);
  expect(await named(page, 'option')).toEqual([]);
  // Nobody speaks for a while, and the bar says until when.
  const [first] = await cuesOn(popup);
  if (!first) throw new Error('no lines');
  await over(page);
  expect(first.start).toBeGreaterThan(5000);
  // After the title, which it says first.
  expect(await said(page)).toContain('Sintel');
  await expect.poll(() => said(page), { timeout: 15_000 }).toMatch(/First line at \d+:\d\d/);
  // And then it is there.
  await page.evaluate((s) => {
    (document.querySelector('video') as HTMLVideoElement).currentTime = s;
  }, 1);
  await popup.evaluate(
    async ([tabId, ms]) => {
      await chrome.scripting.executeScript({
        target: { tabId: tabId as number },
        func: (m: number) => void globalThis.__tsdb?.offset(m),
        args: [ms as number],
      });
    },
    [popup.tabId, 900 - first.start],
  );
  await expect.poll(() => showing(popup)).not.toBe('');
  await expect.poll(() => said(page)).not.toMatch(/First line/);
  // A key pressed on the page is the page's again.
  await page.keyboard.press('k');
  expect(await heard(page)).toContain('k');
});

test('a show asks for its episode', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await over(page);
  await expect.poll(() => barButtons(page)).toContain('Search');
  await barButton(page, 'Search');
  await page.keyboard.type('breaking bad', { delay: 20 });
  await expect
    .poll(() => named(page, 'option'), { timeout: 20_000 })
    .toContainEqual(expect.stringMatching(/^Breaking Bad.*Series/));
  await barButton(page, /^Breaking Bad.*Series/, 'option');
  await expect.poll(() => named(page, 'radio'), { timeout: 20_000 }).toContain('Season 2');
  await barButton(page, 'Season 2', 'radio');
  await expect.poll(() => named(page, 'option')).toContainEqual(expect.stringMatching(/^3/));
  // One step back is to the titles.
  await page.keyboard.press('Escape');
  await expect
    .poll(() => named(page, 'option'))
    .toContainEqual(expect.stringMatching(/^Breaking Bad.*Series/));
  await barButton(page, /^Breaking Bad.*Series/, 'option');
  await expect.poll(() => named(page, 'radio'), { timeout: 20_000 }).toContain('Season 1');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect
    .poll(async () => (await cuesOn(popup)).length, { timeout: 20_000 })
    .toBeGreaterThan(5);
  await popup.reload();
  await expect(popup.locator('#now')).toBeVisible({ timeout: 20_000 });
});

test('says so when nothing is found, and a press on the player ends it', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await over(page);
  await expect.poll(() => barButtons(page)).toContain('Search');
  await barButton(page, 'Search');
  await page.keyboard.type('zzqx qqzx xxqz', { delay: 20 });
  await expect.poll(() => said(page), { timeout: 20_000 }).toContain('No match');
  await page.mouse.click(400, 330);
  await expect.poll(() => barButtons(page)).toContain('Auto identify video');
  await page.mouse.move(900, 650);
  await expect.poll(() => barShown(popup), { timeout: 10_000 }).toBe(false);
});

/** What the box over the video says at the moment. */
async function said(page: Page): Promise<string> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Accessibility.enable');
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  await cdp.detach();
  return nodes
    .filter((n) => n.role?.value === 'StaticText')
    .map((n) => n.name?.value)
    .join(' | ');
}
