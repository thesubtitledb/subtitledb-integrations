import type { Page } from '@playwright/test';
import { answerBackground } from './firefox.js';
import {
  alignTo,
  BASE,
  barBox,
  barButton,
  barButtons,
  barShown,
  expect,
  FIREFOX,
  named,
  ORIGIN,
  openPopup,
  place,
  SRT,
  said,
  showing,
  tabIds,
  test,
} from './fixtures.js';

/**
 * The built Chrome extension against the live API: what a viewer does in the popup,
 * and what lands on the page.
 */

test('finds the title, searches the API, and draws the picked file over the video', async ({
  open,
}) => {
  const searches: string[] = [];
  const names = new Set<string>();
  const { page, popup } = await open('/plain.html');
  popup.on('request', (r) => {
    if (r.url().startsWith('https://api.thesubtitledb.org/')) {
      searches.push(r.url());
      // A poster is asked for by the browser itself.
      if (r.resourceType() === 'fetch') names.add(r.headers()['user-agent'] ?? '');
    }
  });

  await expect(popup.locator('#q')).toHaveValue('Sintel');
  await expect(popup.locator('#year')).toHaveValue('2010');

  // The search runs on its own: the page named the film.
  const rows = popup.locator('#list .res');
  await expect(rows.first()).toBeVisible({ timeout: 20_000 });
  await expect(popup.locator('#match b')).toContainText('Sintel');
  await rows.first().click();
  await expect(popup.locator('#now')).toBeVisible();
  await expect(rows.first().getByRole('img', { name: 'On screen' })).toBeVisible();

  const last = await popup.evaluate(
    () => (window as { __tsdbLast?: { first: { start: number; text: string } } }).__tsdbLast,
  );
  expect(last?.first.text).toBeTruthy();
  await alignTo(popup, last?.first.start ?? 0);
  await page.bringToFront();
  const words = (s: string) => s.replace(/<[^>]+>/g, '').replace(/\s+/g, '');
  await expect.poll(async () => words(await showing(popup))).toBe(words(last?.first.text ?? ''));
  await expect(page.locator('tsdb-subtitles')).toHaveCount(1);

  // The downloads are recorded against the extension, not the browser.
  expect(
    searches.some((u) => u.includes(`client=${FIREFOX ? 'firefox' : 'chrome'}-extension`)),
  ).toBe(true);
  // And asked for without the site and credit lines stamped on either end.
  expect(searches.some((u) => u.includes('/get/') && u.includes('remove_watermark=true'))).toBe(
    true,
  );
  if (FIREFOX) {
    for (const n of names) expect(n).toMatch(/TheSubtitleDB-Extension\/\d+\.\d+\.\d+ \(firefox\)$/);
    return;
  }
  const rules = await popup.evaluate(() =>
    (
      chrome as unknown as {
        declarativeNetRequest: {
          getSessionRules(): Promise<{ action: { requestHeaders: { value: string }[] } }[]>;
        };
      }
    ).declarativeNetRequest.getSessionRules(),
  );
  expect(rules[0]?.action.requestHeaders[0]?.value).toMatch(
    /TheSubtitleDB-Extension\/\d+\.\d+\.\d+ \(chrome\)$/,
  );
});

test('sync, hide and remove act on what is on screen', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await popup.locator('#file').setInputFiles(SRT);
  await expect(popup.locator('#nowMeta')).toHaveText('Your file');
  await page.bringToFront();
  await expect.poll(() => showing(popup)).toBe('Hello from a file');

  await popup.getByRole('button', { name: '+1', exact: true }).click();
  await popup.getByRole('button', { name: '+0.1', exact: true }).click();
  await expect(popup.locator('#nowOffset')).toHaveText('+1.1 s');
  // A line that starts at 0:00 shown 1.1 s later is not on screen at 0:00 yet.
  await expect.poll(() => showing(popup)).toBe('');
  await popup.locator('#nowReset').click();
  await expect(popup.locator('#nowOffset')).toHaveText('0 s');
  await expect.poll(() => showing(popup)).toBe('Hello from a file');

  await popup.locator('#nowHide').click();
  await expect(popup.locator('#nowHide')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => showing(popup)).toBe('');
  await popup.locator('#nowHide').click();
  await expect.poll(() => showing(popup)).toBe('Hello from a file');

  await popup.locator('#nowRemove').click();
  await expect(popup.locator('#now')).toBeHidden();
  await expect.poll(() => showing(popup)).toBe('');
});

test('an ad or the next video in the same player is left without the lines of the film', async ({
  open,
}) => {
  const { page, popup } = await open('/plain.html');
  /** Puts another video into the element, under an address of its own, and waits for a frame. */
  const play = (file: string, path?: string) =>
    page.evaluate(
      async ([file, path]) => {
        const src = URL.createObjectURL(await (await fetch(`/media/${file}`)).blob());
        const frames = async () => {
          for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
        };
        // A site changes its address first, and has the next video a moment later.
        if (path) history.pushState(null, '', path);
        await frames();
        const v = document.querySelector('video') as HTMLVideoElement;
        v.src = src;
        await new Promise((ok) => v.addEventListener('loadedmetadata', ok, { once: true }));
        await frames();
      },
      [file, path] as const,
    );
  const [film, ad] = ['sintel-excerpt.webm', 'sintel-opus.webm'];
  await page.bringToFront();

  // Picked while an ad plays, it is for the film after it.
  await play(ad);
  await popup.locator('#file').setInputFiles(SRT);
  await expect.poll(() => showing(popup)).toBe('Hello from a file');
  await play(film);
  expect(await showing(popup)).toBe('Hello from a file');

  await play(ad);
  expect(await showing(popup)).toBe('');
  const during = await openPopup(popup.context(), page.url());
  await expect(during.locator('#now')).toBeHidden();
  await during.close();
  await page.bringToFront();
  await play(film);
  expect(await showing(popup)).toBe('Hello from a file');

  // The next episode is as long to the second.
  await play(film, '/plain.html?episode=2');
  expect(await showing(popup)).toBe('');
});

test('appearance is saved and redrawn in the page', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await popup.locator('#file').setInputFiles(SRT);
  await page.bringToFront();
  await expect.poll(() => showing(popup)).toBe('Hello from a file');
  const size = () =>
    page
      .locator('tsdb-subtitles')
      .evaluate((h) => Number.parseFloat((h as HTMLElement).style.fontSize));
  // 360 px tall at the default 4.6 %.
  await expect.poll(size).toBeCloseTo(16.6, 0);

  await popup.locator('#lookBtn').click();
  await expect(popup.locator('#look')).toBeVisible();
  await popup.locator('#lkSize').fill('9');
  await popup.locator('input[name=color][value="#ffd60a"]').check();
  await expect(popup.locator('#lkSizeOut')).toHaveText('9.0%');
  await expect.poll(size).toBeCloseTo(32.4, 0);
  const saved = await popup.evaluate(() => chrome.storage.sync.get('style'));
  expect(saved.style).toMatchObject({ size: 9, color: '#ffd60a' });

  // A popup opened later starts from what was saved.
  const again = await openPopup(popup.context(), page.url());
  await again.locator('#lookBtn').click();
  await expect(again.locator('#lkSize')).toHaveValue('9');
  await again.locator('#lkReset').click();
  await expect.poll(size).toBeCloseTo(16.6, 0);

  // A preset sets several things at once and is marked as the one in use.
  await again.locator('[data-preset=yellow]').click();
  await expect(again.locator('[data-preset=yellow]')).toHaveAttribute('aria-pressed', 'true');
  const yellow = await again.evaluate(() => chrome.storage.sync.get('style'));
  expect(yellow.style).toMatchObject({ color: '#ffd60a', box: 0, edge: 'outline', weight: 700 });
});

/** Types a search once the popup is done with the one it ran for the page. */
async function typeSearch(popup: Page, text: string): Promise<void> {
  await expect
    .poll(() =>
      popup.evaluate(() => {
        const go = document.getElementById('go') as HTMLButtonElement;
        return !(document.getElementById('search') as HTMLElement).hidden && !go.disabled;
      }),
    )
    .toBe(true);
  await popup.locator('#q').fill(text);
}

test('the bar on the video syncs and resizes without the popup', async ({ open }) => {
  const { page, popup } = await open('/plain.html');
  await popup.locator('#file').setInputFiles(SRT);
  await page.bringToFront();
  await expect.poll(() => showing(popup)).toBe('Hello from a file');
  const box = await page.locator('#v').boundingBox();
  await page.mouse.move((box?.x ?? 0) + 200, (box?.y ?? 0) + 200);
  await page.mouse.move((box?.x ?? 0) + 210, (box?.y ?? 0) + 210);

  const shown = () => barShown(popup);
  await expect.poll(shown).toBe(true);
  await page.mouse.move(900, 650);
  await page.mouse.move(905, 655);
  await expect.poll(shown, { timeout: 3000 }).toBe(false);
  await page.mouse.move((box?.x ?? 0) + 200, (box?.y ?? 0) + 200);
  await page.mouse.move((box?.x ?? 0) + 210, (box?.y ?? 0) + 210);
  await expect.poll(shown).toBe(true);

  await barButton(page, 'Later');
  // The mouse rests on the button it has clicked, and the bar goes all the same.
  await expect.poll(shown).toBe(false);
  // The first line starts at 0:00; half a second later it is not on screen yet.
  await expect.poll(() => showing(popup)).toBe('');
  await barButton(page, 'Bigger text');
  const sizeNow = async () => {
    const got = await popup.evaluate(() => chrome.storage.sync.get('style'));
    return (got.style as { size?: number } | undefined)?.size;
  };
  await expect.poll(sizeNow).toBe(5);
  const again = await openPopup(popup.context(), page.url());
  await expect(again.locator('#nowOffset')).toHaveText('+0.5 s');

  // Without a subtitle the bar is there to get one.
  await barButton(page, 'Remove subtitles');
  await expect(again.locator('#boot')).toBeHidden();
  await page.mouse.move((box?.x ?? 0) + 200, (box?.y ?? 0) + 200);
  await expect.poll(() => barButtons(page)).toContain('Auto identify video');
  expect(await barButtons(page)).toContain('AI transcription');
  // Out of sight, but there for the keyboard.
  await page.mouse.move(900, 650);
  await expect.poll(shown).toBe(false);
});

test('the bar can be closed for a video, and turned off for all', async ({ open }) => {
  const { page, popup } = await open('/plain.html?still');
  await page.bringToFront();
  const over = async () => {
    const box = await page.locator('#v').boundingBox();
    await page.mouse.move((box?.x ?? 0) + 200, (box?.y ?? 0) + 200);
    await page.mouse.move((box?.x ?? 0) + 210, (box?.y ?? 0) + 210);
  };
  const gone = async () => {
    await over();
    await page.waitForTimeout(800);
    await expect(page.locator('tsdb-subtitles')).toHaveCount(0);
  };
  await over();
  await expect.poll(() => barButtons(page)).toContain('Close for this video');
  // The X beside the label does it, and so does the menu's own.
  const closes = (await barButtons(page)).filter((b) => b === 'Close for this video');
  expect(closes).toHaveLength(2);
  await barButton(page, 'Close for this video');
  await gone();
  // Nor when the popup is opened on it again.
  let again = await openPopup(popup.context(), page.url());
  await page.bringToFront();
  await gone();

  // Loading the page again brings it back, and turning it off and on.
  await page.reload();
  await over();
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('Close for this video');
  await barButton(page, 'Close for this video', 'button', true);
  await gone();
  again = await openPopup(popup.context(), page.url());
  await again.locator('#setBtn').click();
  await again.locator('#barOn').uncheck();
  await again.locator('#barOn').check();
  await over();
  await expect.poll(() => barButtons(page)).toContain('Auto identify video');
  await again.locator('#barOn').uncheck();
  await gone();
});

test('a site can have no bar on a video, until the viewer opens the popup', async ({ context }) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/player.html?long=700&still&inside&bare`);
  const mark = (on: string, set: boolean) =>
    page.locator(on).evaluate((e, set) => void e.toggleAttribute('data-tsdb-no-overlay', set), set);
  const over = async () => {
    await page.mouse.move(300, 200);
    await page.mouse.move(310, 210);
  };
  const buttons = async () => {
    await over();
    return barButtons(page);
  };
  const none = async () => {
    await over();
    await page.waitForTimeout(3000);
    await over();
    await expect(page.locator('tsdb-subtitles')).toHaveCount(0);
  };
  await none();
  // Put on the component it is the same, and taken away the bar is there.
  await mark('div', true);
  await mark('#v', false);
  await none();
  await mark('div', false);
  await expect.poll(buttons, { timeout: 20_000 }).toContain('Auto identify video');
  // While it is there too.
  await mark('#v', true);
  await expect(page.locator('tsdb-subtitles')).toHaveCount(0);

  const popup = await openPopup(context, page.url());
  await page.bringToFront();
  await over();
  await expect.poll(() => barShown(popup)).toBe(true);
  await expect.poll(buttons).toContain('Auto identify video');
  // It stays once the popup is closed, and is closed as anywhere.
  await popup.close();
  await page.waitForTimeout(1500);
  await expect.poll(buttons).toContain('Close for this video');
  await barButton(page, 'Close for this video');
  await none();

  await page.reload();
  await none();
});

test('the bar is on the video beside one that is to have none', async ({ context }) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/player.html?long=700&still&bare&beside`);
  await page.bringToFront();
  const at = await page.locator('#other').boundingBox();
  await page.mouse.move((at?.x ?? 0) + 200, (at?.y ?? 0) + 100);
  await page.mouse.move((at?.x ?? 0) + 210, (at?.y ?? 0) + 110);
  await expect.poll(() => barButtons(page), { timeout: 20_000 }).toContain('Auto identify video');
  // Nor does it go to that one when it plays.
  await page.locator('#v').evaluate((v: HTMLVideoElement) => v.play());
  await page.waitForTimeout(1500);
  await page.mouse.move((at?.x ?? 0) + 200, (at?.y ?? 0) + 100);
  expect((await barBox(page)).y).toBeGreaterThan(at?.y ?? 0);
});

test('the label is dragged out of the way, and its menu comes along', async ({ open }) => {
  const { page } = await open('/player.html?long=600');
  await page.bringToFront();
  await page.mouse.move(400, 300);
  await page.mouse.move(410, 310);
  await expect.poll(() => barButtons(page)).toContain('AI transcription');
  const at = await barBox(page);
  const drag = async (dx: number, dy: number) => {
    const b = await barBox(page);
    await page.mouse.move(b.x + 20, b.y + 8);
    await page.mouse.down();
    await page.mouse.move(b.x + 20 + dx / 2, b.y + 8 + dy / 2, { steps: 4 });
    await page.mouse.move(b.x + 20 + dx, b.y + 8 + dy, { steps: 4 });
    await page.mouse.up();
  };
  const player = await page.evaluate(() =>
    (document.querySelector('video') as HTMLVideoElement).getBoundingClientRect().toJSON(),
  );
  await drag(120, 60);
  await expect.poll(async () => Math.round((await barBox(page)).x - at.x)).toBe(120);
  expect(Math.round((await barBox(page)).y - at.y)).toBe(60);
  // The menu is still open, under it.
  const search = await place(page, 'Search');
  expect(Math.abs(search.x - at.x - 120)).toBeLessThan(30);
  expect(search.y).toBeGreaterThan(at.y + 60);

  // In the far corner it stays on the video, and the menu opens upwards and to the left.
  await drag(player.width, player.height);
  const corner = await barBox(page);
  expect(corner.x + corner.width).toBeLessThan(player.x + player.width);
  expect(corner.y).toBeLessThan(player.y + player.height - 20);
  expect(corner.y).toBeGreaterThan(player.y + player.height - 60);
  const up = await place(page, 'Search');
  expect(up.y).toBeLessThan(corner.y);
  expect(up.x + up.width).toBeLessThan(player.x + player.width);
  // It was no press, and the buttons do what they did.
  await barButton(page, 'Search');
  await expect.poll(() => named(page, 'button')).toContain('Back');
});

test('suggestions lead to a show, its seasons and an episode', async ({ open }) => {
  const { popup } = await open('/two.html');
  await typeSearch(popup, 'Breaking Bad');
  const show = popup
    .locator('#suggest li')
    .filter({ has: popup.locator('b', { hasText: /^Breaking Bad$/ }) })
    .filter({ hasText: 'Series' })
    .first();
  await expect(show).toBeVisible({ timeout: 20_000 });
  await show.click();

  await expect(popup.locator('#hero')).toBeVisible({ timeout: 20_000 });
  await expect(popup.locator('#match b')).toContainText('Breaking Bad');
  await expect(popup.locator('#site')).toHaveAttribute(
    'href',
    'https://thesubtitledb.org/search?q=tt0903747',
  );
  await expect(popup.locator('#rstate')).toHaveText('Pick an episode.');
  // Nothing left from the search before.
  await expect(popup.locator('#list .res')).toHaveCount(0);
  await expect(popup.locator('#heroPoster')).toHaveCSS('background-image', /\/p\/w185\//);
  await popup.locator('#seasonChips button', { hasText: /^S1$/ }).click();
  await popup.locator('#episodeChips button').first().click();
  await expect(popup.locator('#match small')).toContainText('S1 E1', { timeout: 20_000 });
  const rows = popup.locator('#list .res');
  await expect(rows.first()).toBeVisible({ timeout: 20_000 });
  // No video length on this page: the score comes from nothing, so none is drawn.
  await expect(popup.locator('#list .ring')).toHaveCount(0);

  // Another season drops the episode from the header and asks again.
  await popup.locator('#seasonChips button', { hasText: /^S2$/ }).click();
  await expect(popup.locator('#match small')).not.toContainText('S1 E1');
  await expect(popup.locator('#rstate')).toHaveText('Pick an episode.');

  // Typing another title puts what was found out of the way.
  await typeSearch(popup, 'Sintel');
  await expect(popup.locator('#suggest li').first()).toBeVisible({ timeout: 20_000 });
  await expect(popup.locator('#hero')).toBeHidden();
  await popup.locator('#q').press('Escape');
  await expect(popup.locator('#hero')).toBeVisible();
});

test('the heading beside the player names the film when the page only names the site', async ({
  open,
  context,
}) => {
  const url = 'https://example.org/player';
  await context.route(url, (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html lang="en"><head><title>zzqx player qqzx</title>
        <meta property="og:title" content="zzqx player qqzx"></head>
        <body><h1>zzqx player qqzx</h1><h2>Films</h2>
        <section><h2>Sintel</h2><div><video width="640" height="360"></video></div></section>
        </body></html>`,
    }),
  );
  const { popup } = await open(url);
  await expect(popup.locator('#match b')).toHaveText('Sintel', { timeout: 20_000 });
});

test('dark by default; theme and interface language are saved', async ({ open }) => {
  const { page, popup: first } = await open('/two.html');
  let popup = first;
  await expect(popup.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(popup.locator('html')).toHaveAttribute('lang', 'en');
  await popup.locator('#setBtn').click();
  await expect(popup.locator('#settings')).toBeVisible();
  await popup.locator('#theme').selectOption('light');
  await expect(popup.locator('html')).toHaveAttribute('data-theme', 'light');

  await popup.locator('#uiLang').selectOption('ar');
  // It loads itself again, and in Firefox a test loses it there.
  if (FIREFOX) popup = await openPopup(popup.context(), page.url());
  await expect(popup.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(popup.locator('html')).toHaveAttribute('lang', 'ar');
  await expect(popup.locator('html')).toHaveAttribute('data-theme', 'light');

  const again = await openPopup(popup.context(), page.url());
  await expect(again.locator('html')).toHaveAttribute('dir', 'rtl');
  await again.locator('#setBtn').click();
  await again.locator('#uiLang').selectOption('');
  const last = FIREFOX ? await openPopup(popup.context(), page.url()) : again;
  await expect(last.locator('html')).toHaveAttribute('dir', 'ltr');
  await expect(last.locator('#go')).toHaveAttribute('aria-label', 'Search');
});

test('diagnostics and help with translations are on, and what is picked is kept', async ({
  open,
}) => {
  const { page, popup } = await open('/two.html');
  await popup.locator('#setBtn').click();
  await expect(popup.locator('#diagnostics')).toBeChecked();
  await expect(popup.locator('#helpTranslate')).toBeChecked();
  await expect(popup.locator('#helpNote')).toBeHidden();
  await popup.locator('#helpWhy').click();
  await expect(popup.locator('#helpNote')).toContainText('This uses your GPU');
  await expect(popup.locator('#helpTranslate')).toBeChecked();
  await popup.locator('#diagnostics').uncheck();
  await popup.locator('#helpTranslate').uncheck();

  const again = await openPopup(popup.context(), page.url());
  await again.locator('#setBtn').click();
  await expect(again.locator('#diagnostics')).not.toBeChecked();
  await expect(again.locator('#helpTranslate')).not.toBeChecked();
});

test('a video in another origin’s iframe', async ({ open }) => {
  const { page, popup } = await open('/iframe.html');
  // The top page names the film; the player frame only says "Video player".
  await expect(popup.locator('#q')).toHaveValue('Sintel');
  await expect(popup.locator('#vlist')).toBeHidden();
  await popup.locator('#file').setInputFiles(SRT);
  await page.bringToFront();
  await expect.poll(() => showing(popup)).toBe('Hello from a file');
  const frame = page.frames().find((f) => f.url().includes('127.0.0.1'));
  await expect(frame?.locator('tsdb-subtitles') ?? page.locator('none')).toHaveCount(1);
  await expect(page.locator('tsdb-subtitles')).toHaveCount(0);
});

test('a video inside an open shadow root', async ({ open }) => {
  const { page, popup } = await open('/shadow.html');
  await popup.locator('#file').setInputFiles(SRT);
  await page.bringToFront();
  await expect.poll(() => showing(popup)).toBe('Hello from a file');
  const box = await page.locator('tsdb-subtitles').boundingBox();
  expect(box).toMatchObject({ x: 0, y: 0, width: 640, height: 360 });
});

test('fullscreen: inside the fullscreen element, and on a track when the video is', async ({
  open,
}) => {
  const { page, popup } = await open('/plain.html');
  await popup.locator('#file').setInputFiles(SRT);
  await page.bringToFront();
  await expect.poll(() => showing(popup)).toBe('Hello from a file');

  await page.locator('#fsWrap').click();
  await expect(page.locator('#wrap > tsdb-subtitles')).toHaveCount(1);
  await expect.poll(() => showing(popup)).toBe('Hello from a file');
  await page.evaluate(() => document.exitFullscreen());

  await page.locator('#fsVideo').click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const t = Array.from((document.getElementById('v') as HTMLVideoElement).textTracks);
        const ours = t.find((x) => x.label === 'SubtitleDB');
        return ours ? `${ours.mode} ${ours.cues?.length}` : 'none';
      }),
    )
    .toBe('showing 2');
  await page.evaluate(() => document.exitFullscreen());
  await expect(page.locator('body > tsdb-subtitles')).toHaveCount(1);
});

test('lists every video big enough to subtitle, the biggest first', async ({ open }) => {
  const { popup } = await open('/two.html');
  await expect(popup.locator('#vlist')).toBeVisible();
  await expect(popup.locator('.vrow')).toHaveCount(2);
  await expect(popup.locator('.vrow').first()).toContainText('640 × 360');
  await expect(popup.locator('.vrow').first()).toHaveAttribute('aria-checked', 'true');
  await popup.locator('.vrow').nth(1).click();
  await expect(popup.locator('.vrow').nth(1)).toHaveAttribute('aria-checked', 'true');
});

test('says why on a page extensions cannot touch', async ({ context }) => {
  // A browser page's address is hidden from the extension: its tab is the new one.
  const before = await tabIds(context);
  const page = await context.newPage();
  await page.goto(FIREFOX ? 'about:license' : 'chrome://version', { waitUntil: 'commit' });
  const id = (await tabIds(context)).find((t) => !before.includes(t));
  const popup = await openPopup(context, id ?? 0);
  await expect(popup.locator('#noticeTitle')).toHaveText("Doesn't work on this page");
  await expect(popup.locator('#search')).toBeHidden();
});

test('a typed search with no match says so', async ({ open }) => {
  const { popup } = await open('/two.html');
  await typeSearch(popup, 'zzqx no such film qqzx');
  await popup.locator('#go').click();
  await expect(popup.locator('#rstate')).toHaveText('No match', { timeout: 20_000 });
  // No src yet on these videos: it can be asked for, and says what it waits for.
  await popup.locator('#aiStart').click();
  await expect(popup.locator('#ai')).toContainText('Press play to start');
});

test('a page gets no worker of ours', async ({ context }) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/two.html`);
  const answered = await page.evaluate(async (base) => {
    const f = document.createElement('iframe');
    f.src = `${base}/worker.html`;
    document.body.append(f);
    // In Firefox a page cannot open it at all.
    await Promise.race([
      new Promise((r) => f.addEventListener('load', r)),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
    const ch = new MessageChannel();
    let got = false;
    ch.port1.onmessage = () => {
      got = true;
    };
    f.contentWindow?.postMessage({ tsdb: 'spawn', token: crypto.randomUUID() }, '*', [ch.port2]);
    await new Promise((r) => setTimeout(r, 1500));
    return got;
  }, BASE);
  expect(answered).toBe(false);
});

test('an ad on the page that never ends loading holds nothing up', async ({ context }) => {
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/slow.html`, { waitUntil: 'commit' });
  await expect(page.locator('#v')).toBeVisible();
  // Waits for the popup to have found the video.
  const popup = await openPopup(context, page.url());
  await expect(popup.locator('#findBtn')).toBeVisible();
  await popup.locator('#file').setInputFiles(SRT);
  await expect.poll(() => showing(popup), { timeout: 5000 }).toBe('Hello from a file');
});

test('a title that does not fit goes to its end under the mouse', async ({ open }) => {
  const { page, popup } = await open('/player.html?long=600');
  const long = 'A Film With a Name That Is Much Too Long for Its Row, and the End of It';
  const json = {
    results: [long, 'Short'].map((name, i) => ({
      imdb: `tt000000${i + 1}`,
      name,
      year: 2007,
      media_type: 'movie',
      subtitle_count: 3,
    })),
  };
  await popup
    .context()
    .route(/\/search\/suggest/, (r) =>
      r.fulfill({ headers: { 'access-control-allow-origin': '*' }, json }),
    );
  if (FIREFOX) await answerBackground(popup.context(), { '/search/suggest': JSON.stringify(json) });
  await popup.locator('#q').fill('a film');
  const titles = popup.locator('#suggest b');
  await expect(titles).toHaveCount(2);
  const at = (i: number) =>
    titles.nth(i).evaluate((e) => Number.parseFloat(getComputedStyle(e).textIndent));
  expect(await at(0)).toBe(0);
  await titles.nth(0).hover();
  await expect.poll(() => at(0), { timeout: 10_000 }).toBeLessThan(-30);
  // Its end can be read before it goes back.
  const over = await titles.nth(0).evaluate((e) => {
    const [a] = e.getAnimations();
    a?.pause();
    if (a) a.currentTime = Number(a.effect?.getTiming().duration) / 2 + 100;
    const r = document.createRange();
    r.selectNodeContents(e);
    return r.getBoundingClientRect().right - e.getBoundingClientRect().right;
  });
  expect(Math.abs(over)).toBeLessThan(3);
  // It is back as it was once the mouse is on another, and that one fits.
  await titles.nth(1).hover();
  expect([await at(0), await at(1)]).toEqual([0, 0]);

  // The same in the search on the video.
  await page.bringToFront();
  await page.mouse.move(400, 300);
  await page.mouse.move(410, 310);
  await expect.poll(() => barButtons(page)).toContain('Search');
  // Pressed twice, the label is the search, ready to type.
  const label = await place(page, 'Subtitles');
  await page.mouse.dblclick(label.x + label.width / 2, label.y + 8);
  await page.keyboard.type('a film');
  await expect.poll(() => said(page), { timeout: 10_000 }).toContain(long);
});
