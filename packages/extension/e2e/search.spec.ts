import type { Page } from '@playwright/test';
import {
  barButton,
  barButtons,
  barChoose,
  barShown,
  cuesOn,
  expect,
  named,
  said,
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
  await expect
    .poll(() => named(page, 'option'), { timeout: 20_000 })
    .toContainEqual(expect.stringMatching(/Sintel/));

  await page.keyboard.type('sintel 2010', { delay: 20 });
  await page.waitForTimeout(400);
  await expect
    .poll(() => named(page, 'option'), { timeout: 20_000 })
    .toContainEqual(expect.stringMatching(/Sintel/));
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

test('the language is chosen on the video, and the same film comes in it', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await over(page);
  await expect.poll(() => barButtons(page)).toContain('Search');
  await barButton(page, 'Search');
  await expect
    .poll(() => named(page, 'option'), { timeout: 20_000 })
    .toContainEqual(expect.stringMatching(/Sintel/));
  await page.keyboard.type('sintel 2010', { delay: 20 });
  await page.waitForTimeout(400);
  await expect
    .poll(() => named(page, 'option'), { timeout: 20_000 })
    .toContainEqual(expect.stringMatching(/Sintel/));
  await page.keyboard.press('Enter');
  await expect.poll(() => said(page), { timeout: 20_000 }).toContain('Loaded Sintel');
  await over(page);
  await barButton(page, 'Search');
  await barChoose(page, 'Subtitle language', 'es');
  const on = () =>
    popup.evaluate(async (tabId) => {
      const [got] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => globalThis.__tsdb?.scan().loaded?.language ?? '',
      });
      return got?.result ?? '';
    }, popup.tabId);
  await expect.poll(on, { timeout: 40_000 }).toBe('es');
  // The popup has it too.
  await expect(popup.locator('#lang')).toHaveValue('es');
  // One there is none in says so, and what is on stays.
  await over(page);
  await barButton(page, 'Search');
  await barChoose(page, 'Subtitle language', 'no');
  await expect.poll(() => said(page), { timeout: 40_000 }).toContain('No Norwegian subtitles');
  expect(await on()).toBe('es');
});

test('a title opens to the subtitles it has, and another one is tried', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  const on = () =>
    popup.evaluate(async (tabId) => {
      const [got] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => globalThis.__tsdb?.scan().loaded?.id ?? 0,
      });
      return got?.result ?? 0;
    }, popup.tabId);
  const options = () => named(page, 'option');
  await over(page);
  await expect.poll(() => barButtons(page)).toContain('Search');
  await barButton(page, 'Search');
  await page.keyboard.type('sintel 2010', { delay: 20 });
  // How many there are in the language that is chosen.
  const many = /^Show subtitles \d+$/;
  await expect
    .poll(() => named(page, 'button'), { timeout: 20_000 })
    .toContainEqual(expect.stringMatching(many));
  const titles = (await options()).length;
  await barButton(page, many);
  await expect
    .poll(options, { timeout: 20_000 })
    .toContainEqual(expect.stringMatching(/^Show all/));
  expect((await options()).length).toBe(titles + 5);
  await barButton(page, /^Show all/, 'option');
  await expect.poll(options).not.toContainEqual(expect.stringMatching(/^Show all/));
  expect((await options()).length).toBeGreaterThan(titles + 5);
  // And closes again.
  await barButton(page, many);
  await expect.poll(async () => (await options()).length).toBe(titles);

  // The same with the keys: to the title, into its list, and the second in that.
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowRight');
  await expect.poll(async () => (await options()).length, { timeout: 20_000 }).toBe(titles + 5);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(() => said(page), { timeout: 20_000 }).toContain('Loaded Sintel');
  const first = await on();
  expect(first).toBeGreaterThan(0);

  // It is as it was, for another.
  await over(page);
  await barButton(page, 'Search');
  await expect.poll(options).toContainEqual(expect.stringMatching(/^Show all/));
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(on, { timeout: 20_000 }).not.toBe(first);
});

test('the style is set on the video, where it can be seen', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await over(page);
  await expect.poll(() => barButtons(page)).toContain('Subtitle style');
  await barButton(page, 'Subtitle style');
  await expect.poll(() => said(page)).toContain('This is how subtitles will look.');
  await barChoose(page, 'Text colour', '#ffd60a');
  await barButton(page, 'Size +');
  const kept = () =>
    popup.evaluate(async () => (await chrome.storage.sync.get('style')).style as object);
  await expect.poll(kept).toMatchObject({ color: '#ffd60a', size: 5 });
  await barButton(page, 'Reset');
  await expect.poll(kept).toMatchObject({ color: '#ffffff', size: 4.6 });
  // Back to the rest of the menu.
  await barButton(page, 'Subtitle style');
  await expect.poll(() => barButtons(page)).toContain('Search');
});

test.describe('AI translation', () => {
  test.use({ translator: true });

  test('starts with the language that is picked, and Stop brings back what there was', async ({
    open,
  }) => {
    test.setTimeout(150_000);
    const { page, popup } = await open('/plain.html');
    const now = () =>
      popup.evaluate(async (tabId) => {
        const [got] = await chrome.scripting.executeScript({
          target: { tabId },
          func: () => {
            const t = globalThis.__tsdb;
            return { to: t?.near()?.translation?.to ?? null, phase: t?.status().phase };
          },
        });
        return got?.result;
      }, popup.tabId);
    await over(page);
    await expect.poll(() => barButtons(page)).toContain('Search');
    await barButton(page, 'Search');
    await page.keyboard.type('sintel 2010', { delay: 20 });
    await page.waitForTimeout(400);
    await expect
      .poll(() => named(page, 'option'), { timeout: 20_000 })
      .toContainEqual(expect.stringMatching(/Sintel/));
    await page.keyboard.press('Enter');
    await expect.poll(() => said(page), { timeout: 20_000 }).toContain('Loaded Sintel');
    await over(page);
    await expect.poll(() => barButtons(page)).toContain('AI translation');
    await barButton(page, 'AI translation');
    expect(await named(page, 'button')).not.toContain('Translate');
    expect(await named(page, 'button')).not.toContain('Stop');
    await barChoose(page, 'Translate to', 'es');
    // There is a Spanish one, which is offered first.
    await expect.poll(() => said(page), { timeout: 30_000 }).toContain('Spanish subtitles found');
    await barButton(page, 'No, translate with AI');
    await expect.poll(async () => (await now())?.to).toBe('es');
    await expect.poll(async () => (await now())?.phase, { timeout: 90_000 }).toBe('translated');
    // The popup has the same language and the same Stop.
    await expect(popup.locator('#trTo')).toHaveValue('es');
    await expect(popup.locator('#trStop')).toBeVisible();
    await over(page);
    await barButton(page, /^AI translation/);
    await barButton(page, 'Stop');
    await expect.poll(async () => (await now())?.to).toBe(null);
    await expect(popup.locator('#trTo')).toHaveValue('');
    await expect(popup.locator('#trStop')).toBeHidden();
    // From the menu's first page it is one press.
    await barChoose(page, 'Translate to', 'es');
    await expect.poll(() => said(page), { timeout: 30_000 }).toContain('Spanish subtitles found');
    await barButton(page, 'No, translate with AI');
    await expect.poll(async () => (await now())?.phase, { timeout: 90_000 }).toBe('translated');
    await over(page);
    await barButton(page, 'AI translation: Stop');
    await expect.poll(async () => (await now())?.to).toBe(null);
    expect(await barButtons(page)).not.toContain('AI translation: Stop');
  });
});
