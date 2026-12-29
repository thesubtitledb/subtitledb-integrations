import type { Page } from '@playwright/test';
import type { Loaded } from '../src/shared.js';
import {
  barButton,
  barButtons,
  barChoose,
  expect,
  named,
  openPopup,
  type Popup,
  showing,
  test,
} from './fixtures.js';

/** Two subtitles at once: from files for what is drawn, from the live API for what is found. */

const srt = (name: string, lines: [string, string, string][]) => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.from(
    lines.map(([a, b, text], i) => `${i + 1}\n00:00:${a} --> 00:00:${b}\n${text}\n`).join('\n'),
  ),
});
/** Lines enough, at uneven times, for the two files to be told to belong together. */
const rest = (by: number): [string, string, string][] =>
  [24, 26.1, 27.3, 30.8, 32, 36.7, 38.1, 39.2, 43.9, 45, 49.6, 51.3, 56.2].map((t, i) => [
    (t + by).toFixed(3).replace('.', ','),
    (t + by + 0.9).toFixed(3).replace('.', ','),
    `${i}`,
  ]);
const FIRST = srt('first.srt', [
  ['00,000', '10,000', 'One'],
  ['12,000', '20,000', 'Two'],
  ...rest(0),
]);
const SECOND = srt('second.srt', [
  ['03,200', '09,000', 'Uno'],
  ['15,200', '23,300', 'Dos'],
  ...rest(3.2),
]);

/** The two blocks in the closed shadow root: their classes and where they are drawn. */
async function blocks(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  type Node = Awaited<ReturnType<typeof cdp.send<'DOM.getDocument'>>>['root'];
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const found: { cls: string; y: number; text: string }[] = [];
  const textOf = (n: Node): string => n.nodeValue + (n.children ?? []).map(textOf).join('');
  const walk = async (n: Node): Promise<void> => {
    const at = (n.attributes ?? []).indexOf('class');
    const cls = at >= 0 ? (n.attributes?.[at + 1] ?? '') : '';
    if (/^sub\b/.test(cls)) {
      const box = await cdp.send('DOM.getBoxModel', { nodeId: n.nodeId }).catch(() => null);
      if (box) found.push({ cls, y: box.model.content[1] ?? 0, text: textOf(n) });
      return;
    }
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) await walk(c);
  };
  await walk(root);
  await cdp.detach();
  return found;
}

const seek = (page: Page, s: number) =>
  page.evaluate((t) => {
    (document.getElementById('v') as HTMLVideoElement).currentTime = t;
  }, s);

async function both(popup: Popup): Promise<void> {
  await popup.locator('#file').setInputFiles(FIRST);
  await expect(popup.locator('#add2')).toBeVisible();
  await popup.locator('#file2').setInputFiles(SECOND);
  await expect(popup.locator('#now2')).toBeVisible();
}

test('two files are drawn together, moved together and moved apart', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await both(popup);
  await expect(popup.locator('#meta2')).toHaveText('Your file');
  await page.bringToFront();
  // The second file is 3.2 s late: its lines start with the first's.
  await expect.poll(() => showing(popup)).toBe('One / Uno');

  // The second line ends first: the first stays where it was, not a line lower.
  const before = (await blocks(page)).find((b) => b.text.includes('One'));
  await seek(page, 8);
  await expect.poll(() => showing(popup)).toBe('One');
  const after = (await blocks(page)).find((b) => b.text.includes('One'));
  expect(after?.y).toBe(before?.y);

  // The first one's sync moves both; the second one's moves it alone.
  await popup.locator('[data-shift="1000"]').click();
  await popup.locator('[data-shift2="1000"]').click();
  await expect(popup.locator('#offset2')).toHaveText('+1 s');
  await seek(page, 13.5);
  await expect.poll(() => showing(popup)).toBe('Two');
  await seek(page, 14.5);
  await expect.poll(() => showing(popup)).toBe('Two / Dos');

  await popup.locator('#hide2').click();
  await expect.poll(() => showing(popup)).toBe('Two');
  await popup.locator('#hide2').click();
  await expect.poll(() => showing(popup)).toBe('Two / Dos');
  await popup.locator('#nowHide').click();
  await expect.poll(() => showing(popup)).toBe('');
  await popup.locator('#nowHide').click();

  // Another file for the first keeps the second.
  await popup.locator('#nowReset').click();
  await popup.locator('#file').setInputFiles({ ...FIRST, name: 'again.srt' });
  await expect(popup.locator('#nowLabel')).toHaveText('again.srt');
  await expect.poll(() => showing(popup)).toBe('Two / Dos');
  // So do two at once, of which one answers before the second was compared with the other.
  const kept = await popup.evaluate(async (tabId) => {
    const [got] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const api = globalThis.__tsdb as NonNullable<typeof globalThis.__tsdb>;
        const { vid, label, language, id } = api.scan().loaded as NonNullable<Loaded>;
        // Read as soon as it answers, as the popup does.
        const load = async () => {
          const cues = [{ start: 12_000, end: 20_000, text: 'Two' }];
          const now = await api.load({ vid, label, language, id, cues });
          return now?.second?.label;
        };
        return Promise.all([load(), load()]);
      },
    });
    return got?.result;
  }, popup.tabId);
  expect(kept).toEqual(['second.srt', 'second.srt']);

  // What is on screen outlives the popup.
  const later = await openPopup(popup.context(), page.url());
  await expect(later.locator('#label2')).toHaveText('second.srt');
  await later.locator('#remove2').click();
  await expect(later.locator('#add2')).toBeVisible();
  await expect.poll(() => showing(popup)).toBe('Two');
});

test('the bar swaps, hides and repeats', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await both(popup);
  await page.bringToFront();
  await seek(page, 15);
  await expect.poll(() => showing(popup)).toBe('Two / Dos');
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await barButton(page, 'Swap the two subtitles');
  await expect.poll(() => showing(popup)).toBe('Dos / Two');
  const ys = Object.fromEntries((await blocks(page)).map((b) => [b.text.slice(-3), b.y]));
  expect(ys.Dos).toBeLessThan(ys.Two ?? 0);
  await barButton(page, 'Hide the second subtitle');
  await expect.poll(() => showing(popup)).toBe('Two');
  await barButton(page, 'Show the second subtitle');
  await expect.poll(() => showing(popup)).toBe('Dos / Two');

  const now = () => page.locator('#v').evaluate((v) => (v as HTMLVideoElement).currentTime);
  await barButton(page, 'Repeat this line');
  await expect.poll(now).toBeCloseTo(11.85, 1);
  await barButton(page, 'Repeat this line');
  await expect.poll(now).toBe(0);
});

test('its style: top of the video, and blurred until pointed at or paused', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await both(popup);
  await popup.locator('#lookBtn').click();
  await expect(popup.locator('#lkSample2')).toBeVisible();
  await popup.locator('#lkPlace').selectOption('top');
  await popup.locator('#lkBlur').check();
  await page.bringToFront();
  const second = async () => (await blocks(page)).find((b) => b.text.includes('Uno'));
  await expect.poll(async () => (await second())?.y ?? 999).toBeLessThan(100);

  // Paused: it can be read.
  expect((await second())?.cls).toBe('sub');
  await page.mouse.move(320, 250);
  await page.locator('#v').evaluate((v) => {
    (v as HTMLVideoElement).playbackRate = 0.1;
    return (v as HTMLVideoElement).play();
  });
  await expect.poll(async () => (await second())?.cls).toBe('sub blur');
  await page.mouse.move(320, ((await second())?.y ?? 0) + 5);
  await expect.poll(async () => (await second())?.cls).toBe('sub');
  await page.mouse.move(320, 250);
  await expect.poll(async () => (await second())?.cls).toBe('sub blur');
});

test('both are on the track when the video itself is fullscreen', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await both(popup);
  await page.bringToFront();
  await page.locator('#fsVideo').click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const t = Array.from((document.getElementById('v') as HTMLVideoElement).textTracks).find(
          (x) => x.label === 'SubtitleDB',
        );
        return Array.from(t?.cues ?? [])
          .slice(0, 3)
          .map((c) => (c as VTTCue).text);
      }),
    )
    .toEqual(['One\nUno', 'One', 'Two\nDos']);
});

test('a language picked once is found, timed and brought back by itself', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  const rows = popup.locator('#list .res');
  await expect(rows.first()).toBeVisible({ timeout: 20_000 });
  await rows.first().click();
  await expect(popup.locator('#add2')).toBeVisible();
  await popup.locator('#lang2').selectOption('es');
  await expect(popup.locator('#meta2')).toContainText('Spanish', { timeout: 20_000 });
  await expect(popup.locator('#meta2')).not.toContainText('Check timing');

  // The list can be turned to the second subtitle, to choose another file for it.
  await popup.locator('input[name=slot][value=second]').check({ force: true });
  await expect(popup.locator('#lang')).toHaveValue('es');
  await expect(popup.locator('#list .res[aria-current=true]')).toHaveCount(1, { timeout: 20_000 });
  const other = popup.locator('#list .res:not([aria-current])').first();
  const name = await other.getAttribute('title');
  const first = await popup.locator('#nowLabel').textContent();
  // The list is turned back while the file loads: it still goes to the second.
  await popup.route('**/get/**', async (route) => {
    await new Promise((done) => setTimeout(done, 1500));
    await route.continue();
  });
  await other.click();
  await popup.locator('input[name=slot][value=first]').check({ force: true });
  await expect(popup.locator('#label2')).toHaveText(name ?? '', { timeout: 20_000 });
  await expect(popup.locator('#nowLabel')).toHaveText(first ?? '');
  await popup.unroute('**/get/**');

  // Next time, picking the first is enough.
  await popup.locator('#nowRemove').click();
  await expect.poll(() => showing(popup)).toBe('');
  const again = await openPopup(popup.context(), page.url());
  await expect(again.locator('#lang')).toHaveValue('en');
  await again.locator('#list .res').first().click({ timeout: 20_000 });
  await expect(again.locator('#meta2')).toContainText('Spanish', { timeout: 20_000 });
});

test('the second language is chosen on the video as well', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  const rows = popup.locator('#list .res');
  await expect(rows.first()).toBeVisible({ timeout: 20_000 });
  await rows.first().click();
  await expect(popup.locator('#add2')).toBeVisible();
  await page.bringToFront();
  await page.mouse.move(400, 300);
  await expect.poll(() => barButtons(page)).toContain('AI translation');
  await barChoose(page, 'Second language', 'es');
  // The popup, which was open, has it as well.
  await expect(popup.locator('#meta2')).toContainText('Spanish', { timeout: 30_000 });
  await expect(popup.locator('#meta2')).not.toContainText('Check timing');
  await expect.poll(() => barButtons(page)).toContain('Hide the second subtitle');
  await barChoose(page, 'Second language', '');
  await expect(popup.locator('#add2')).toBeVisible({ timeout: 10_000 });
  await expect(popup.locator('#lang2')).toHaveValue('');
  expect(await barButtons(page)).not.toContain('Hide the second subtitle');

  // The next film that is picked on the video has its own.
  await barChoose(page, 'Second language', 'es');
  await expect(popup.locator('#meta2')).toContainText('Spanish', { timeout: 30_000 });
  await barButton(page, 'Remove subtitles');
  await expect.poll(() => barButtons(page)).not.toContain('Remove subtitles');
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
  await expect(popup.locator('#meta2')).toContainText('Spanish', { timeout: 30_000 });
});
