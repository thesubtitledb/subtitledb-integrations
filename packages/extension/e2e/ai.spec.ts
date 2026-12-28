import {
  alignTo,
  barButton,
  barButtons,
  expect,
  ORIGIN,
  openPopup,
  SRT,
  showing,
  test,
} from './fixtures.js';

/**
 * AI subtitles end to end: the popup starts SubBot on the Sintel clip, the workers run
 * in the extension's frame, the 44 MB model comes from HuggingFace, and lines land on
 * the video's own track as SubBot's renderer puts them there on the site.
 */

test.describe.configure({ timeout: 300_000 });

test('SubBot writes subtitles for a video on the page', async ({ open, context }) => {
  // No corpus match, so the run transcribes rather than switching to a TSDB file.
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [] },
    }),
  );
  const { page, popup } = await open('/plain.html');
  await expect(popup.locator('#ai')).toBeVisible({ timeout: 20_000 });
  await expect(popup.locator('#aiStart')).toBeEnabled();
  await popup.locator('#quality').selectOption('fast');
  await popup.locator('#spoken').selectOption('en');
  await popup.locator('#aiStart').click();
  await expect(popup.locator('#aiStop')).toBeVisible();
  await expect(popup.locator('#aiSteps')).toContainText('AI model');

  await page.bringToFront();
  await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).play());

  // The status the popup polls moves through the model download to live lines.
  await expect(popup.locator('#ai')).toContainText(/Done|\d \/ \d/, { timeout: 240_000 });
  await expect(popup.locator('#aiText')).not.toHaveClass(/bad/);
  // Lines land on the track SubBot's renderer adds, named as on the site.
  const cues = () =>
    page.evaluate(() => {
      const v = document.getElementById('v') as HTMLVideoElement;
      const t = Array.from(v.textTracks).find((x) => x.label === 'AI subtitles (English)');
      return t?.mode === 'showing' ? (t.cues?.length ?? 0) : -1;
    });
  await expect.poll(cues, { timeout: 120_000 }).toBeGreaterThan(0);

  const stop = popup.locator('#aiStop');
  if (await stop.isVisible()) await stop.click();
  await expect(stop).toBeHidden();
  await expect(popup.locator('#aiOpts')).toBeVisible();
});

/**
 * A player that feeds the video itself, on a page that lets in only what allows it: its sound
 * is heard as it plays. The API's answers are ours, as the clip is not the start of the film.
 */
test('a film with no title is named by its sound', async ({ open, context }) => {
  const json = (body: object) => ({ headers: { 'access-control-allow-origin': '*' }, json: body });
  let asked = 0;
  await context.route(/\/v1\/by-cues\b/, async (r) => {
    asked += (r.request().postDataJSON() as { cues: unknown[] }).cues.length;
    const file = {
      language: 'en',
      format: 'srt',
      release_name: '',
      shift_ms: 0,
      hits: 9,
      download_url: 'https://api.thesubtitledb.org/get/3871796',
    };
    const title = { imdb: 'tt1727587', media_type: 'movie', name: 'Sintel', year: 2010 };
    await r.fulfill(json({ title, subtitles: [file] }));
  });
  const { page, popup } = await open('/stream.html');
  await expect(popup.locator('#rstate')).toHaveText('No match', { timeout: 20_000 });
  // Nothing to read ahead in, so subtitles cannot be written for it.
  await expect(popup.locator('#ai')).toBeHidden();
  await page.bringToFront();
  // From the bar on the video, as with the popup closed.
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('Auto identify video');
  expect(await barButtons(page)).not.toContain('AI transcription');
  await barButton(page, 'Auto identify video');
  await expect.poll(() => barButtons(page)).toContain('Stop');
  await popup.reload();
  const steps = popup.locator('#findSteps');
  await expect(steps).toContainText('AI model', { timeout: 20_000 });
  await expect(steps).toContainText(/Listening\s*\d:\d\d \/ \d:\d\d/, { timeout: 240_000 });
  await expect(steps).toContainText(/Words: \d+/, { timeout: 60_000 });
  await expect(popup.locator('#now')).toBeVisible({ timeout: 120_000 });
  expect(asked).toBeGreaterThan(0);
  await expect(popup.locator('#q')).toHaveValue('Sintel');
  await expect(popup.locator('#nowLabel')).toHaveText('Sintel');
  await expect(popup.locator('#find')).toBeHidden();
  await expect(popup.locator('#list .res').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('tsdb-subtitles')).toHaveCount(1);
});

test('auto sync answers in the popup and on the bar', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await popup.locator('#file').setInputFiles(SRT);
  await expect(popup.locator('#syncBtn')).toBeVisible();
  await alignTo(popup, 5000);
  await page.bringToFront();
  await popup.locator('#syncBtn').evaluate((b: HTMLElement) => b.click());
  // One line over half of the clip tells nothing: it is left as the viewer has it.
  await expect(popup.locator('#syncText')).toHaveText('Could not sync', { timeout: 60_000 });
  await expect(popup.locator('#nowOffset')).not.toHaveText('0 s');
  expect(await showing(popup)).not.toBe('');
});

test('the bar comes by itself on a film, and what belongs to one goes with it', async ({
  context,
}) => {
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [] },
    }),
  );
  const page = await context.newPage();
  // The popup is not opened: the film alone does it.
  await page.goto(`${ORIGIN}/player.html?long=700`);
  await page.mouse.move(200, 200);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('Auto identify video');

  const state = () =>
    page.evaluate(() => {
      const v = document.querySelector('video') as HTMLVideoElement;
      return { rate: v.playbackRate, muted: v.muted };
    });
  const before = await state();
  await barButton(page, 'Auto identify video');
  await expect.poll(async () => (await state()).rate, { timeout: 20_000 }).toBeGreaterThan(1);
  await expect.poll(() => barButtons(page)).toContain('Stop');

  // The next film: nothing runs any more, and it plays as the first one did.
  await page.evaluate(() => (globalThis as unknown as { next(s: number): void }).next(900));
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('Auto identify video');
  expect(await barButtons(page)).not.toContain('Stop');
  expect(await state()).toEqual(before);

  // So with a subtitle.
  const popup = await openPopup(context, page.url());
  await popup.locator('#file').setInputFiles(SRT);
  await expect.poll(() => showing(popup)).toBe('Hello from a file');
  await page.bringToFront();
  await page.evaluate(() => (globalThis as unknown as { next(s: number): void }).next(1100));
  await page.mouse.move(200, 200);
  await expect.poll(() => barButtons(page)).toContain('Auto identify video');
  expect(await showing(popup)).toBe('');
  const again = await openPopup(context, page.url());
  await expect(again.locator('#now')).toBeHidden();
});

test('a short video, and one on a page with the bar turned off, are left alone', async ({
  context,
}) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/player.html?long=100`);
  await page.waitForTimeout(2500);
  await expect(page.locator('tsdb-subtitles')).toHaveCount(0);
  const popup = await openPopup(context, page.url());
  await popup.locator('#setBtn').click();
  await popup.locator('#barOn').uncheck();
  await popup.close();
  const other = await context.newPage();
  await other.goto(`${ORIGIN}/player.html?long=700`);
  await other.waitForTimeout(2500);
  await expect(other.locator('tsdb-subtitles')).toHaveCount(0);
});

test('a player that reads a playlist is not touched to be listened to', async ({
  open,
  context,
}) => {
  let asked = 0;
  await context.route(/\/v1\/by-cues\b/, (r) => {
    asked++;
    return r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [] },
    });
  });
  const { page, popup } = await open('/player.html?list');
  await page.waitForFunction(() => (document.querySelector('video')?.currentTime ?? 0) > 0.5);
  await popup.reload();
  await expect(popup.locator('#findBtn')).toBeVisible({ timeout: 20_000 });
  await page.evaluate(() => {
    const v = document.querySelector('video') as HTMLVideoElement;
    v.addEventListener('ratechange', () => document.body.setAttribute('data-touched', 'yes'));
  });
  await page.bringToFront();
  await popup.locator('#q').fill('');
  await popup.locator('#findBtn').evaluate((b: HTMLElement) => b.click());
  await expect(popup.locator('#findText')).toHaveText('Not recognised', { timeout: 60_000 });
  expect(asked).toBeGreaterThan(0);
  await expect(page.locator('body')).not.toHaveAttribute('data-touched', 'yes');
});

test('auto sync listens to a player that has no file', async ({ open }) => {
  const { page, popup } = await open('/stream.html');
  await popup.locator('#file').setInputFiles(SRT);
  await expect(popup.locator('#syncBtn')).toBeVisible();
  await page.bringToFront();
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('Auto sync');
  await barButton(page, 'Auto sync');
  await popup.reload();
  await expect(popup.locator('#syncText')).toHaveText('Could not sync', { timeout: 60_000 });
  expect(await page.evaluate(() => document.querySelector('video')?.playbackRate)).toBe(1);
});
