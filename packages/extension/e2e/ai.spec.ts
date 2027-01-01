import type { BrowserContext, Page } from '@playwright/test';
import { answerBackground, lastSent } from './firefox.js';
import {
  alignTo,
  background,
  barBox,
  barButton,
  barButtons,
  barLabel,
  barShown,
  cuesOn,
  expect,
  FIREFOX,
  goOwn,
  named,
  ORIGIN,
  openBar,
  openPopup,
  type Popup,
  SRT,
  said,
  showing,
  test,
} from './fixtures.js';

/**
 * AI subtitles end to end: the popup starts SubBot on the Sintel clip, the workers run
 * in the extension's frame, the 44 MB model comes from HuggingFace, and lines land on
 * the video as they are written.
 */

test.describe.configure({ timeout: 300_000 });
test.use({ model: true });

/** Notes whatever is done to the video that a viewer would see or hear. */
const watch = (page: Page) =>
  page.evaluate(() => {
    const v = document.querySelector('video') as HTMLVideoElement;
    for (const e of ['ratechange', 'seeking', 'volumechange', 'pause'])
      v.addEventListener(e, () => document.body.setAttribute('data-touched', e));
  });

test('SubBot writes subtitles for a video on the page', async ({ open, context }) => {
  // No corpus match, so the run transcribes rather than switching to a TSDB file.
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [] },
    }),
  );
  const { page, popup } = await open('/plain.html');
  await expect(popup.locator('#aiStart')).toBeEnabled({ timeout: 20_000 });
  await popup.locator('#setBtn').click();
  await popup.locator('#quality').selectOption('fast');
  await popup.locator('#spoken').selectOption('en');
  await popup.locator('#backBtn').click();
  await popup.locator('#aiStart').click();
  await expect(popup.locator('#aiStop')).toBeVisible();
  await expect(popup.locator('#ai')).toContainText(/AI model|Starting/);

  await page.bringToFront();
  await page.evaluate(() => (document.getElementById('v') as HTMLVideoElement).play());

  // The status the popup polls moves through the model download to live lines, which are the
  // subtitle on the video once it is over.
  await expect(popup.locator('#main')).toContainText(/Done|\d \/ \d/, { timeout: 240_000 });
  await expect(popup.locator('#aiText')).not.toHaveClass(/bad/);
  // Until they are, they are listed as they come.
  if (await popup.locator('#aiMore').isVisible()) await popup.locator('#aiMore').click();
  const there = async () =>
    (await popup.locator('.said p').count()) > 0 || (await popup.locator('#now').isVisible());
  await expect.poll(there, { timeout: 120_000 }).toBe(true);

  const stop = popup.locator('#aiStop');
  if (await stop.isVisible()) await stop.click();
  await expect(stop).toBeHidden();
  // What was written stays, as a subtitle like any other.
  await expect(popup.locator('#nowLabel')).toHaveText('AI transcription', { timeout: 10_000 });
  await expect(popup.locator('#nowMeta')).toHaveText('English');
  await expect(popup.locator('#aiStart')).toBeVisible();
});

/** The API's answers: the film is Sintel, by what was heard, once `seen` is over. */
async function sintel(context: BrowserContext, seen: Promise<void>): Promise<{ asked: number }> {
  const got = { asked: 0 };
  const json = (body: object) => ({ headers: { 'access-control-allow-origin': '*' }, json: body });
  let srt = '';
  // The file says what was heard, or it would not be taken.
  const at = (ms: number) => new Date(ms).toISOString().slice(11, 23).replace('.', ',');
  await context.route(/\/get\/3871796\b/, (r) =>
    r.fulfill({ headers: { 'access-control-allow-origin': '*' }, body: srt }),
  );
  await context.route(/\/v1\/by-cues\b/, async (r) => {
    const sent = FIREFOX ? await lastSent(context) : (r.request().postData() ?? '');
    const { cues } = JSON.parse(sent) as { cues: { start_ms: number; text: string }[] };
    got.asked += cues.length;
    // Not before what it heard was seen in the popup.
    await seen;
    srt = cues
      .map((c, i) => `${i + 1}\n${at(c.start_ms)} --> ${at(c.start_ms + 2000)}\n${c.text}\n`)
      .join('\n');
    const file = {
      language: 'en',
      format: 'srt',
      release_name: '',
      shift_ms: 0,
      hits: 9,
      download_url: 'https://api.thesubtitledb.org/get/3871796',
    };
    const title = { imdb: 'tt1727587', media_type: 'movie', name: 'Sintel', year: 2010 };
    await r.fulfill(json({ title, confidence: 0.95, subtitles: [file] }));
  });
  return got;
}

/**
 * A player that feeds the video itself, on a page that lets in only what allows it: what it was
 * given is listened to, and the film goes on as if nothing was there. The API's answers are ours, as the clip is not the start of the film.
 */
test('a film with no title is named by its sound', async ({ open, context }) => {
  let go = () => {};
  const seen = new Promise<void>((ok) => {
    go = ok;
  });
  const api = await sintel(context, seen);
  const { page, popup } = await open('/player.html');
  await expect(popup.locator('#rstate')).toHaveText('No match', { timeout: 20_000 });
  await expect(popup.locator('#aiStart')).toBeEnabled();
  await watch(page);
  await page.bringToFront();
  // From the bar on the video, as with the popup closed.
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('Auto identify video');
  expect(await barButtons(page)).toContain('AI transcription');
  await barButton(page, 'Auto identify video');
  await expect.poll(() => barButtons(page)).toContain('Stop');
  await popup.reload();
  const run = popup.locator('#ai');
  await expect(run).toContainText(/Listening \d:\d\d \/ \d:\d\d/, { timeout: 240_000 });
  // Only what runs is not to be pressed.
  await expect(popup.locator('#findBtn')).toBeDisabled();
  await expect(popup.locator('#aiStart')).toBeEnabled();
  // What was heard, each line with its time.
  await popup.locator('#aiMore').click();
  await expect(run.locator('.said p').first()).toHaveText(/^\d+:\d\d.*\w/, { timeout: 60_000 });
  // The popup and the menu on the video say the same, in full.
  await page.bringToFront();
  await page.mouse.move(400, 300);
  await expect.poll(() => barButtons(page)).toContain('Details');
  await barButton(page, 'Details');
  const same = async () => {
    await page.mouse.move(400, 300);
    await openBar(page);
    const there = (await said(page)).replace(/\s+/g, ' ');
    const here = await run.locator('.run b, .run small, .prog span, .prog b').allInnerTexts();
    return here.filter((x) => x.trim() && !there.includes(x.trim().replace(/\s+/g, ' ')));
  };
  await expect.poll(same, { timeout: 30_000 }).toEqual([]);
  go();
  await expect(popup.locator('#now')).toBeVisible({ timeout: 120_000 });
  expect(api.asked).toBeGreaterThan(0);
  await expect(popup.locator('#q')).toHaveValue('Sintel');
  await expect(popup.locator('#nowLabel')).toHaveText('Sintel');
  await expect(popup.locator('#aiText')).toHaveText('Found: Sintel');
  await expect(popup.locator('#ai')).toBeHidden();
  await expect(popup.locator('#list .res').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('tsdb-subtitles')).toHaveCount(1);
  expect(await page.getAttribute('body', 'data-touched')).toBeNull();
  // Named is not enough: its lines are drawn, each at its time.
  const lines = await cuesOn(popup);
  expect(lines.length).toBeGreaterThan(0);
  for (const c of [lines[0], lines.at(-1)]) {
    if (!c) continue;
    await page.evaluate(
      (s) => {
        const v = document.querySelector('video') as HTMLVideoElement;
        v.pause();
        v.currentTime = s;
      },
      (c.start + 100) / 1000,
    );
    await expect.poll(() => showing(popup)).toContain(c.text.split('\n')[0]?.trim() ?? '');
  }
});

test('a film that the address names has its subtitle at once, and in time once it is heard', async ({
  open,
  context,
}) => {
  let go = () => {};
  const api = await sintel(
    context,
    new Promise<void>((ok) => {
      go = ok;
    }),
  );
  let long = 0;
  const headers = { 'access-control-allow-origin': '*' };
  const listed = () => {
    const file = (id: number, duration_s: number) => ({
      id,
      language: 'en',
      format: 'srt',
      duration_s,
      release_name: `File ${id}`,
      download_url: `https://api.thesubtitledb.org/get/${id}`,
    });
    const items = [file(501, long * 3), file(502, long)];
    const title = { imdb: 'tt1727587', media_type: 'movie', name: 'Sintel', year: 2010 };
    return { title, subtitles: { items, total: 2 } };
  };
  const words = (id: string) => `1\n00:00:00,000 --> 00:09:00,000\nThe file ${id}\n`;
  await context.route(/\/v1\/by-imdb\/tt1727587\b/, (r) => r.fulfill({ headers, json: listed() }));
  await context.route(/\/get\/50[12]\b/, (r) =>
    r.fulfill({ headers, body: words(/50\d/.exec(r.request().url())?.[0] ?? '') }),
  );
  const { page, popup } = await open('/player.html?id=tt1727587');
  long = await page.evaluate(() => (document.querySelector('video') as HTMLVideoElement).duration);
  if (FIREFOX)
    await answerBackground(context, {
      '/v1/by-imdb/tt1727587': JSON.stringify(listed()),
      '/get/501': words('501'),
      '/get/502': words('502'),
    });
  await page.bringToFront();
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('Auto identify video');
  await barButton(page, 'Auto identify video');
  // Nothing was asked by what is said yet, and the model may still be on its way.
  await expect(popup.locator('#nowLabel')).toHaveText('Sintel', { timeout: 20_000 });
  await expect.poll(() => showing(popup)).toBe('The file 502');
  await expect(popup.locator('#aiText')).toHaveText('Found: Sintel');
  await expect.poll(() => barLabel(page)).toContain('Sintel');
  // It goes on listening, and the file that says what was heard takes its place.
  await expect.poll(() => api.asked, { timeout: 120_000 }).toBeGreaterThan(0);
  expect(await showing(popup)).toBe('The file 502');
  go();
  await expect
    .poll(async () => (await cuesOn(popup)).some((c) => /The file/.test(c.text)), {
      timeout: 60_000,
    })
    .toBe(false);
  await expect(popup.locator('#nowLabel')).toHaveText('Sintel');
  await expect(popup.locator('#aiText')).toHaveText('Found: Sintel');
});

test('a press is answered at once, also where its part of the extension is still coming', async ({
  context,
}) => {
  const slow = await background(context);
  await slow.evaluate(async (own) => {
    // Firefox has a page there, which another page of the extension can reach.
    const it = own ? await chrome.runtime.getBackgroundPage() : globalThis;
    const { scripting } = (it as typeof globalThis).chrome;
    const real = scripting.executeScript.bind(scripting);
    scripting.executeScript = (async (what: { files?: string[] }) => {
      if (what.files?.includes('ai.js')) await new Promise((r) => setTimeout(r, 6000));
      return real(what as Parameters<typeof real>[0]);
    }) as typeof chrome.scripting.executeScript;
  }, FIREFOX);
  for (const name of ['AI transcription', 'Auto identify video']) {
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/player.html?long=700`);
    // Firefox plays nothing in a tab behind another.
    await page.bringToFront();
    await page.mouse.move(200, 200);
    await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain(name);
    await barButton(page, name);
    expect(await barLabel(page)).toBe(name);
    expect(await barButtons(page)).toContain('Stop');
    // And it goes on by itself.
    await expect.poll(() => said(page), { timeout: 60_000 }).toMatch(/Listening \d:\d\d/);
    await page.close();
  }
});

test('a film is named while subtitles are being written for it', async ({ open, context }) => {
  let go = () => {};
  const seen = new Promise<void>((ok) => {
    go = ok;
  });
  await sintel(context, seen);
  const { page, popup } = await open('/player.html?long=700');
  await page.bringToFront();
  await page.mouse.move(200, 200);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('AI transcription');
  await barButton(page, 'AI transcription');
  await expect.poll(() => written(popup), { timeout: 120_000 }).toBeGreaterThan(0);
  await barButton(page, 'Auto identify video');
  await expect.poll(() => barLabel(page)).toBe('Auto identify video');
  // What was written stays until then.
  expect(await written(popup)).toBeGreaterThan(0);
  go();
  await expect.poll(() => said(page), { timeout: 60_000 }).toContain('Found: Sintel');
  await expect.poll(() => onVideo(popup)).toBe('Sintel');
});

/** How many lines are on the video, and whose subtitle that is. */
const written = (popup: Popup) =>
  popup.evaluate(async (tabId) => {
    const [got] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => globalThis.__tsdb?.near()?.lines.length ?? 0,
    });
    return got?.result ?? 0;
  }, popup.tabId);

const phase = (popup: Popup) =>
  popup.evaluate(async (tabId) => {
    const [got] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => globalThis.__tsdbAi?.status().phase ?? '',
    });
    return got?.result ?? '';
  }, popup.tabId);

/** Notes on the page what is put on the video first, and what runs then. */
const noteFirst = (popup: Popup) =>
  popup.evaluate(async (tabId) => {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const api = globalThis.__tsdb;
        if (!api) return;
        const write = api.write.bind(api);
        api.write = (vid, lines, language) => {
          const at = globalThis.__tsdbAi?.status().phase;
          document.body.dataset.first ??= `${lines.length > 0} ${at}`;
          write(vid, lines, language);
        };
      },
    });
  }, popup.tabId);

const onVideo = (popup: Popup) =>
  popup.evaluate(async (tabId) => {
    const [got] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => globalThis.__tsdb?.scan().loaded?.label ?? '',
    });
    return got?.result ?? '';
  }, popup.tabId);

test('auto sync answers in the popup and on the bar', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await popup.locator('#file').setInputFiles(SRT);
  await expect(popup.locator('#syncBtn')).toBeVisible();
  await alignTo(popup, 5000);
  await page.bringToFront();
  await popup.locator('#syncBtn').evaluate((b: HTMLElement) => b.click());
  // One line over half of the clip tells nothing: it is left as the viewer has it.
  await expect(popup.locator('#syncText')).toHaveText("Couldn't sync this subtitle", {
    timeout: 60_000,
  });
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

  await barButton(page, 'Auto identify video');
  await expect.poll(() => barButtons(page)).toContain('Stop');

  // The next film: nothing runs any more, and it plays as the first one did.
  await page.evaluate(() => (globalThis as unknown as { next(s: number): void }).next(900));
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('Auto identify video');
  expect(await barButtons(page)).not.toContain('Stop');

  // So with a subtitle.
  const popup = await openPopup(context, page.url());
  await popup.locator('#file').setInputFiles(SRT);
  await expect.poll(() => showing(popup)).toBe('Hello from a file');
  await page.bringToFront();
  await page.evaluate(() => (globalThis as unknown as { next(s: number): void }).next(1100));
  await page.mouse.move(200, 200);
  await expect.poll(() => barButtons(page)).toContain('Auto identify video');
  // At once, or as soon as the length of the new one is known.
  await expect.poll(() => showing(popup), { timeout: 2000 }).toBe('');
  const again = await openPopup(context, page.url());
  await expect(again.locator('#now')).toBeHidden();
});

test('the bar comes on a film that is not playing yet', async ({ context }) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/player.html?long=700&still`);
  await page.mouse.move(200, 200);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('AI transcription');
  expect(await page.evaluate(() => document.querySelector('video')?.paused)).toBe(true);
});

test('the bar comes before the player loads anything, and what is pressed waits for that', async ({
  context,
}) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/player.html?long=700&lazy&still`);
  expect(await page.evaluate(() => document.querySelector('video')?.duration)).toBeNaN();
  await page.mouse.move(200, 200);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('AI transcription');
  await barButton(page, 'AI transcription');
  await expect.poll(() => said(page)).toContain('Press play to start');
  // It says so in the menu too, for as long as the mouse is on that, and is not to be pressed.
  await barButtons(page);
  await page.waitForTimeout(4000);
  expect(await named(page, 'button')).toContain('Stop');
  await page.mouse.click(500, 200);
  await expect
    .poll(() => said(page), { timeout: 60_000 })
    .toMatch(/First line at 0:\d\d|Listening 0:\d\d/);
});

for (const how of ['', '&anew', '&anew=over'])
  test(`a subtitle picked before the player loads anything is there when it plays${how}`, async ({
    context,
  }) => {
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/player.html?long=700&lazy&still${how}`);
    await expect(page.locator('tsdb-subtitles')).toHaveCount(1, { timeout: 20_000 });
    const popup = await openPopup(context, page.url());
    await popup.locator('#file').setInputFiles(SRT);
    await page.bringToFront();
    await page.mouse.click(500, 200);
    await expect
      .poll(() => page.evaluate(() => document.querySelector('video')?.duration))
      .toBe(700);
    await page.waitForTimeout(1200);
    expect(await showing(popup)).toBe('Hello from a file');
  });

for (const how of ['&anew', '&anew=over'])
  test(`the bar and what was pressed go to the video a player makes when it is played${how}`, async ({
    context,
  }) => {
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/player.html?long=700&lazy&still${how}`);
    await page.mouse.move(200, 200);
    await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('AI transcription');
    await barButton(page, 'AI transcription');
    await expect.poll(() => said(page)).toContain('Press play to start');
    await page.mouse.click(500, 200);
    await expect
      .poll(() => said(page), { timeout: 60_000 })
      .toMatch(/First line at 0:\d\d|Listening 0:\d\d/);
  });

test('the next film has its own name, and the bar, before it is played', async ({ context }) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/player.html?long=700&named=Sintel`);
  await expect(page.locator('tsdb-subtitles')).toHaveCount(1, { timeout: 20_000 });
  const popup = await openPopup(context, page.url());
  await expect(popup.locator('#q')).toHaveValue('Sintel');
  await popup.locator('#file').setInputFiles(SRT);
  await expect.poll(() => showing(popup)).toBe('Hello from a file');
  await page.bringToFront();
  await page.evaluate(() => (window as unknown as { another(t: string): void }).another('Heat'));
  await page.waitForTimeout(1500);
  await expect(page.locator('tsdb-subtitles')).toHaveCount(1);
  expect(await showing(popup)).toBe('');
  const again = await openPopup(context, page.url());
  await expect(again.locator('#q')).toHaveValue('Heat');
  // What is started on the video shows in the popup that is open.
  await page.bringToFront();
  await barButton(page, 'AI transcription');
  await expect(again.locator('#aiStop')).toBeVisible({ timeout: 10_000 });
});

test('a subtitle picked for a film that was never played is not for the next one', async ({
  context,
}) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/player.html?long=700&named=Sintel&lazy&still`);
  await expect(page.locator('tsdb-subtitles')).toHaveCount(1, { timeout: 20_000 });
  const popup = await openPopup(context, page.url());
  await popup.locator('#file').setInputFiles(SRT);
  await expect.poll(() => showing(popup)).toBe('Hello from a file');
  await page.bringToFront();
  await page.evaluate(() => {
    const w = window as unknown as { another(t: string, long: number): void };
    w.another('Heat', 800);
  });
  await page.mouse.click(500, 200);
  await expect.poll(() => page.evaluate(() => document.querySelector('video')?.duration)).toBe(800);
  await expect.poll(() => showing(popup)).toBe('');
  await expect(page.locator('tsdb-subtitles')).toHaveCount(1);
});

test('the bar goes from a video that turns out to be short, and stays closed once closed', async ({
  context,
}) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/player.html?long=100&lazy&still`);
  await expect(page.locator('tsdb-subtitles')).toHaveCount(1, { timeout: 20_000 });
  await page.mouse.click(500, 200);
  await expect(page.locator('tsdb-subtitles')).toHaveCount(0);

  await page.goto(`${ORIGIN}/player.html?long=700&lazy&still`);
  await page.mouse.move(200, 200);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('AI transcription');
  await barButton(page, 'Close for this video');
  await expect(page.locator('tsdb-subtitles')).toHaveCount(0);
  await page.mouse.click(500, 200);
  await page.waitForTimeout(2500);
  await expect(page.locator('tsdb-subtitles')).toHaveCount(0);

  // Loaded again it is there, and stays when the film is played.
  await page.reload();
  await expect(page.locator('tsdb-subtitles')).toHaveCount(1, { timeout: 20_000 });
  await page.mouse.click(500, 200);
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(200);
    await page.mouse.move(300 + (i % 2) * 9, 200);
    await expect(page.locator('tsdb-subtitles')).toHaveCount(1, { timeout: 1 });
  }
});

test('the bar comes on a film inside a component', async ({ context }) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/player.html?long=700&inside`);
  await page.mouse.move(200, 200);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('AI transcription');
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
  await watch(page);
  await page.bringToFront();
  await popup.locator('#q').fill('');
  await popup.locator('#findBtn').evaluate((b: HTMLElement) => b.click());
  await expect(popup.locator('#aiText')).toHaveText('Nothing found. Try AI transcription?', {
    timeout: 60_000,
  });
  expect(asked).toBeGreaterThan(0);
  expect(await page.getAttribute('body', 'data-touched')).toBeNull();
});

test('where naming finds nothing, a press on the text writes with what was heard', async ({
  open,
  context,
}) => {
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [] },
    }),
  );
  const { page, popup } = await open('/player.html?list');
  await page.bringToFront();
  await watch(page);
  await page.evaluate(() => document.querySelector('video')?.setAttribute('loop', ''));
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('Auto identify video');
  await barButton(page, 'Auto identify video');
  const none = 'Nothing found. Try AI transcription?';
  await expect.poll(() => said(page), { timeout: 60_000 }).toContain(none);
  await expect(popup.locator('#aiText')).toHaveText(none);
  // What was heard is put on the video first, before anything runs.
  await noteFirst(popup);
  await barButton(page, none);
  await expect.poll(() => page.getAttribute('body', 'data-first')).toBe('true idle');
  await expect.poll(() => phase(popup), { timeout: 60_000 }).toMatch(/^(live|complete)$/);
  expect(await written(popup)).toBeGreaterThan(0);
  expect(await page.getAttribute('body', 'data-touched')).toBeNull();
});

test('where the sound does not name it, the title of the page is asked about', async ({
  open,
  context,
}) => {
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [] },
    }),
  );
  const { page, popup } = await open('/player.html?list');
  await page.bringToFront();
  await page.evaluate(() => {
    document.title = 'Sintel (2010) (open movie)';
    document.querySelector('video')?.setAttribute('loop', '');
  });
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('Auto identify video');
  await barButton(page, 'Auto identify video');
  const ask = 'Lookup subtitles for Sintel (2010)?';
  await expect.poll(() => said(page), { timeout: 60_000 }).toContain(ask);
  await expect(popup.locator('#aiText')).toHaveText(ask, { timeout: 30_000 });
  await barButton(page, ask);
  await expect.poll(() => said(page), { timeout: 40_000 }).toContain('Found: Sintel (2010)');
  expect((await cuesOn(popup)).length).toBeGreaterThan(5);
});

test('a title without a subtitle is not asked about again', async ({ open, context }) => {
  test.skip(FIREFOX, 'what its background asks cannot be answered by a test there');
  const headers = { 'access-control-allow-origin': '*' };
  let down = true;
  await context.route(/\/v1\/by-/, (r) => {
    if (r.request().url().includes('/by-cues'))
      return r.fulfill({ headers, json: { title: null, subtitles: [] } });
    if (down) return r.fulfill({ headers, status: 500, json: {} });
    const subtitles = { total: 0, limit: 20, offset: 0, items: [] };
    return r.fulfill({ headers, json: { title: null, subtitles } });
  });
  const { page, popup } = await open('/player.html?list');
  await page.bringToFront();
  await page.evaluate(() => {
    document.title = 'Sintel (2010)';
    document.querySelector('video')?.setAttribute('loop', '');
  });
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('Auto identify video');
  await barButton(page, 'Auto identify video');
  const ask = 'Lookup subtitles for Sintel (2010)?';
  await expect.poll(() => said(page), { timeout: 60_000 }).toContain(ask);
  // What went wrong can be tried again.
  await barButton(page, ask);
  await expect.poll(() => said(page), { timeout: 30_000 }).toContain('Something went wrong');
  down = false;
  await expect.poll(() => said(page), { timeout: 20_000 }).toContain(ask);
  await barButton(page, ask);
  await expect.poll(() => said(page), { timeout: 20_000 }).toContain('No English subtitles found');
  const ai = 'Nothing found. Try AI transcription?';
  await expect.poll(() => said(page), { timeout: 40_000 }).toContain(ai);
  await expect(popup.locator('#aiText')).toHaveText(ai);
});

test('of films that fit alike one is picked from a list', async ({ open, context }) => {
  const film = (imdb: string, name: string, year: number) => ({
    imdb,
    tmdb_id: null,
    media_type: 'movie',
    name,
    year,
  });
  const candidates = [film('tt0000001', 'Another Film', 1950), film('tt1727587', 'Sintel', 2010)];
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [], candidates },
    }),
  );
  const { page, popup } = await open('/player.html?list');
  await page.bringToFront();
  await page.evaluate(() => document.querySelector('video')?.setAttribute('loop', ''));
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('Auto identify video');
  await barButton(page, 'Auto identify video');
  const which = 'Which one is it?';
  await expect.poll(() => said(page), { timeout: 60_000 }).toContain(which);
  await expect(popup.locator('#aiText')).toHaveText(which, { timeout: 30_000 });
  await barButton(page, which);
  const rows = async () => (await named(page, 'option')).join(' | ');
  await expect.poll(rows, { timeout: 20_000 }).toMatch(/Another Film.*1950.*Sintel.*2010/);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect.poll(() => said(page), { timeout: 40_000 }).toContain('Found: Sintel (2010)');
  expect((await cuesOn(popup)).length).toBeGreaterThan(5);
});

test('a show is named before its episode, and a press on that lists them', async ({
  open,
  context,
}) => {
  const json = (body: object) => ({ headers: { 'access-control-allow-origin': '*' }, json: body });
  const show = { imdb: 'tt0182576', tmdb_id: 1434, media_type: 'tv', name: 'A Show', year: 1999 };
  const candidates = [3, 4].map((episode) => ({ ...show, season: 1, episode }));
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill(json({ title: null, subtitles: [], candidates })),
  );
  const { page, popup } = await open('/player.html?list');
  await page.bringToFront();
  await page.evaluate(() => document.querySelector('video')?.setAttribute('loop', ''));
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('Auto identify video');
  await barButton(page, 'Auto identify video');
  const pick = 'Found: A Show. Pick the episode';
  await expect.poll(() => said(page), { timeout: 60_000 }).toContain(pick);
  await expect(popup.locator('#aiText')).toHaveText(pick);
  await barButton(page, pick);
  await expect
    .poll(async () => (await named(page, 'option')).join(), { timeout: 20_000 })
    .toContain('Chitty Chitty Death Bang');
});

test('subtitles are written for a player that feeds the video itself', async ({
  open,
  context,
}) => {
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [] },
    }),
  );
  const { page, popup } = await open('/player.html');
  await page.bringToFront();
  await watch(page);
  // A player that turns off every track that is not its own.
  await page.evaluate(() => {
    const { textTracks } = document.querySelector('video') as HTMLVideoElement;
    const off = () => {
      for (const t of Array.from(textTracks)) if (t.mode !== 'disabled') t.mode = 'disabled';
    };
    textTracks.addEventListener('change', off);
    textTracks.addEventListener('addtrack', off);
  });
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('AI transcription');
  await barButton(page, 'AI transcription');
  await page.evaluate(() => document.querySelector('video')?.setAttribute('loop', ''));
  await expect.poll(() => showing(popup), { timeout: 240_000, intervals: [200] }).not.toBe('');
  expect(await page.getAttribute('body', 'data-touched')).toBeNull();
});

test('the bar fades while it listens, and the mouse brings it back', async ({ open, context }) => {
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [] },
    }),
  );
  const { page, popup } = await open('/player.html?long=600');
  await page.bringToFront();
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('AI transcription');
  await barButton(page, 'AI transcription');
  // One of these, and nothing that counts up.
  const says = /^(AI transcription|First line at \d+:\d\d|Downloading .*)$/;
  for (let i = 0; i < 5; i++) expect(await barLabel(page)).toMatch(says);
  await expect.poll(() => barButtons(page)).toContain('Stop');
  await expect.poll(() => barShown(popup), { timeout: 10_000 }).toBe(false);
  // The menu goes with it: pointing at the picture brings back the label alone.
  await page.mouse.move(400, 300);
  await expect.poll(() => barShown(popup)).toBe(true);
  expect(await named(page, 'button')).not.toContain('Stop');
  expect(await barButtons(page)).toContain('Stop');
  await page.mouse.move(220, 220);
  await expect.poll(() => barShown(popup)).toBe(true);
  await barButton(page, 'Stop');
  // With or without a line by then.
  await expect.poll(() => barButtons(page)).toContain('Search');
  expect(await barButtons(page)).not.toContain('Stop');
});

test('the model is there before anything is asked of it', async ({ context }) => {
  const page = await context.newPage();
  await goOwn(page, '/worker.html');
  const kept = () =>
    page.evaluate(async () => {
      const cache = await caches.open('tsdb-subbot');
      return (await cache.keys()).map((r) => r.url.split('/').at(-1));
    });
  await expect.poll(kept, { timeout: 120_000 }).toEqual(['ggml-tiny-q8_0.bin']);
});

test('what the player has loaded is not downloaded again, and the label is beside the picture', async ({
  open,
}) => {
  const by = `run${Date.now()}`;
  const { page, popup } = await open(`/shared.html?by=${by}`);
  await page.bringToFront();
  await page.waitForFunction(() => document.body.dataset.fed === 'all');
  await watch(page);
  await page.mouse.move(400, 200);
  await page.mouse.move(410, 210);
  await expect.poll(() => barLabel(page), { timeout: 20_000 }).toBe('Subtitles');
  // The player begins at 30 and its picture at 160.
  const box = await barBox(page);
  expect(box.x).toBeGreaterThan(30);
  expect(box.x + box.width).toBeLessThan(160);
  await barButton(page, 'AI transcription');
  await expect.poll(() => showing(popup), { timeout: 240_000, intervals: [200] }).not.toBe('');
  const asked = async (): Promise<Record<string, number>> =>
    (await page.request.get(`${ORIGIN}/asked?by=${by}`)).json();
  const all = await asked();
  expect(Object.keys(all).length).toBe(18);
  expect(all).toEqual(Object.fromEntries(Object.keys(all).map((k) => [k, 1])));
  expect(await page.getAttribute('body', 'data-touched')).toBeNull();
});

test('how far it is, in the menu, and closing that takes the subtitle too', async ({ open }) => {
  const { page, popup } = await open('/player.html?long=600');
  await page.bringToFront();
  const over = async () => {
    await page.mouse.move(400, 300);
    await page.mouse.move(410, 310);
  };
  await over();
  await expect.poll(() => barButtons(page)).toContain('AI transcription');
  // There is nothing to tell yet.
  expect(await barButtons(page)).not.toContain('Details');
  await barButton(page, 'AI transcription');
  await expect.poll(() => barButtons(page), { timeout: 60_000 }).toContain('Details');
  await barButton(page, 'Details');
  // Its names and what stands beside them.
  await expect.poll(() => said(page), { timeout: 60_000 }).toMatch(/Small model.*\| \d+%/);
  await expect.poll(() => said(page)).toMatch(/First line took.*\| \d+\.\d s/);
  // It stays while the mouse rests on it.
  await page.waitForTimeout(4000);
  expect(await said(page)).toContain('First line took');
  // It goes with the menu.
  await page.mouse.move(400, 500);
  await expect.poll(() => said(page)).not.toContain('First line took');
  const all = 'Close for this video';
  await expect.poll(() => showing(popup), { timeout: 60_000 }).not.toBe('');
  await over();
  await expect.poll(() => barButtons(page)).toContain(all);
  await barButton(page, all, 'button', true);
  await over();
  await page.waitForTimeout(800);
  await expect(page.locator('tsdb-subtitles')).toHaveCount(0);
  expect(await showing(popup)).toBe('');
});

test('subtitles are written on a page without https', async ({ open }) => {
  const { page, popup } = await open(`${ORIGIN.replace('localhost', 'films.test')}/player.html`);
  expect(await page.evaluate(() => isSecureContext)).toBe(false);
  await page.bringToFront();
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('AI transcription');
  await barButton(page, 'AI transcription');
  await page.evaluate(() => document.querySelector('video')?.setAttribute('loop', ''));
  await expect.poll(() => showing(popup), { timeout: 240_000, intervals: [200] }).not.toBe('');
});

/** The film of a File, and one that a player is given piece by piece and cannot be sure of. */
test('auto sync listens where there is no file to fetch', async ({ open }) => {
  const { page, popup } = await open('/stream.html');
  await popup.locator('#file').setInputFiles(SRT);
  await expect(popup.locator('#syncBtn')).toBeVisible();
  await page.bringToFront();
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('Auto sync');
  await barButton(page, 'Auto sync');
  await popup.reload();
  await expect(popup.locator('#syncText')).toHaveText("Couldn't sync this subtitle", {
    timeout: 60_000,
  });

  await page.goto(`${ORIGIN}/player.html`);
  const again = await openPopup(page.context(), page.url());
  await again.locator('#file').setInputFiles(SRT);
  await page.bringToFront();
  await watch(page);
  await page.mouse.move(220, 220);
  await expect.poll(() => barButtons(page)).toContain('Auto sync');
  await barButton(page, 'Auto sync');
  await expect.poll(() => barButtons(page)).toContain('Stop');
  // It goes on until it is sure or stopped.
  await barButton(page, 'Stop');
  await expect.poll(() => barButtons(page)).toContain('Auto sync');
  expect(await page.getAttribute('body', 'data-touched')).toBeNull();
});

test('says so when nobody speaks in a film', async ({ open }) => {
  const { popup } = await open('/plain.html?silent');
  await popup.locator('#aiStart').click();
  await expect(popup.locator('#aiText')).toHaveText('Nobody is speaking in this video', {
    timeout: 40_000,
  });
  await expect(popup.locator('#aiStart')).toBeVisible();
});

test('goes on after an ad in the same player', async ({ context }) => {
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [] },
    }),
  );
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/player.html?long=700`);
  await page.mouse.move(200, 200);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('AI transcription');
  const popup = await openPopup(context, page.url());
  await popup.locator('#setBtn').click();
  await popup.locator('#quality').selectOption('fast');
  await popup.locator('#backBtn').click();
  await popup.locator('#aiStart').click();
  await popup.locator('#aiMore').click();
  await page.bringToFront();
  const said = popup.locator('.said p');
  await expect.poll(() => said.count(), { timeout: 200_000 }).toBeGreaterThan(1);

  const put = (s: number) =>
    page.evaluate((n) => (globalThis as unknown as { next(s: number): void }).next(n), s);
  await put(70);
  await expect(popup.locator('#ai')).toContainText('Paused');
  await put(700);
  await expect(popup.locator('#ai')).not.toContainText('Paused', { timeout: 20_000 });
  // What was written before it is still there.
  await expect.poll(() => said.count(), { timeout: 60_000 }).toBeGreaterThan(1);
  await expect(popup.locator('#aiStop')).toBeVisible();
});

test('a broadcast is written as it goes on, with an ad in it, until it ends', async ({ open }) => {
  // Its clock began ten hours ago, and it ends after a minute and a half.
  const { page, popup } = await open('/live.html?at=36000&ahead=8&end=24');
  await page.bringToFront();
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('AI transcription');
  // No file is known for it.
  await expect.poll(() => barButtons(page)).not.toContain('Auto identify video');
  await watch(page);
  await popup.locator('#aiStart').click();
  await page.bringToFront();
  await expect.poll(() => showing(popup), { timeout: 60_000, intervals: [200] }).not.toBe('');
  await barButton(page, 'Details');
  await expect.poll(() => said(page)).toMatch(/Listening \d+:\d\d \|/);
  expect(await said(page)).not.toMatch(/Infinity|NaN|%|\d:\d\d \/|First line at/);
  expect(await page.getAttribute('body', 'data-touched')).toBeNull();

  await page.evaluate(() => (globalThis as unknown as { ad(s: number): void }).ad(8));
  await expect(popup.locator('#ai')).toContainText('Paused');
  await expect(popup.locator('#ai')).not.toContainText('Paused', { timeout: 30_000 });
  await expect.poll(() => showing(popup), { timeout: 60_000, intervals: [200] }).not.toBe('');

  // The lines stay, as a subtitle like any other.
  await expect(popup.locator('#aiStop')).toBeHidden({ timeout: 120_000 });
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page)).toContain('Remove subtitles');
  expect((await cuesOn(popup)).every((c) => c.start > 36_000_000)).toBe(true);
});

test('a broadcast that only gets longer is known as one', async ({ open }) => {
  const { page, popup } = await open('/live.html?grows=1&before=120&ahead=8');
  await page.bringToFront();
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('AI transcription');
  await expect
    .poll(() => barButtons(page), { timeout: 30_000 })
    .not.toContain('Auto identify video');
  await popup.reload();
  await expect(popup.locator('#aiStart')).toBeVisible({ timeout: 20_000 });
  await expect(popup.locator('#findBtn')).toBeHidden();
});

test('naming ends when what looked like a film is a broadcast', async ({ open, context }) => {
  await context.route(/\/v1\/by-cues\b/, (r) =>
    r.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { title: null, subtitles: [] },
    }),
  );
  const { page } = await open('/live.html?grows=1&before=120&ahead=8');
  await page.bringToFront();
  await page.mouse.move(200, 200);
  await page.mouse.move(210, 210);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('Auto identify video');
  await barButton(page, 'Auto identify video');
  await expect.poll(() => said(page), { timeout: 30_000 }).toContain('Nothing found');
  expect(await barButtons(page)).not.toContain('Stop');
});

test('a broadcast of which only the last half minute is kept has the bar too', async ({ open }) => {
  const { page, popup } = await open('/live.html?grows=1&before=20&ahead=8&keep=20');
  await page.bringToFront();
  // It shows itself for a moment, which may be over before the popup is there.
  const seen = async () => {
    await page.mouse.move(200, 200);
    await page.mouse.move(210, 210);
    return barShown(popup);
  };
  await expect.poll(seen, { timeout: 30_000 }).toBe(true);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('AI transcription');
  // It is a film until it has got longer.
  await expect
    .poll(() => barButtons(page), { timeout: 20_000 })
    .not.toContain('Auto identify video');
});
