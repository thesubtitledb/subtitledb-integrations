import { alignTo, barButton, barButtons, expect, SRT, showing, test } from './fixtures.js';

/**
 * AI subtitles end to end: the popup starts SubBot on the Sintel clip, the workers run
 * in the extension's frame, the 44 MB model comes from HuggingFace, and lines land on
 * the video's own track as SubBot's renderer puts them there on the site.
 */

test.describe.configure({ timeout: 300_000 });

test('SubBot writes subtitles for a video on the page', async ({ open, context }) => {
  // No corpus match, so the run transcribes rather than switching to a TSDB file.
  await context.route(/\/v1\/subbot\/identify\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { match: null, files: [], probes: 0, runner_up: 0 },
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
  await context.route(/\/v1\/subbot\/identify\b/, async (r) => {
    asked += (r.request().postDataJSON() as { cues: unknown[] }).cues.length;
    const match = {
      sub_id: 3871796,
      download_url: '',
      imdb_id: 'tt1727587',
      season: 0,
      episode: 0,
      lang: 'en',
      shift_ms: 0,
    };
    await r.fulfill(json({ match, files: [], probes: 1, runner_up: 0 }));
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
