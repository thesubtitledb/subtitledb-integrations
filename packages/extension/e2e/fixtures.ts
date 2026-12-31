import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, test as base, chromium, expect, type Page } from '@playwright/test';
import {
  type Drawn,
  desk,
  drawn,
  FIREFOX_BASE,
  goOwnFirefox,
  keepSent,
  launchFirefox,
} from './firefox.js';

export const ORIGIN = `http://localhost:${process.env.PORT ?? 4180}`;
/** All of this runs in Firefox instead with playwright.firefox.config.ts. */
export const FIREFOX = process.env.TARGET === 'firefox';
const DIST = realpathSync(join(import.meta.dirname, '../dist', FIREFOX ? 'firefox' : 'chrome'));

/**
 * The id Chrome gives an unpacked extension: the first 32 hex digits of the SHA-256
 * of its absolute path, written with the letters a to p.
 */
const EXTENSION_ID = createHash('sha256')
  .update(DIST)
  .digest('hex')
  .slice(0, 32)
  .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + Number.parseInt(c, 16)));
/** Where the extension's own pages are. */
export const BASE = FIREFOX ? FIREFOX_BASE : `chrome-extension://${EXTENSION_ID}`;
/** Opens one of them. */
export const goOwn = async (page: Page, path: string): Promise<void> => {
  if (FIREFOX) await goOwnFirefox(page, path);
  else await page.goto(BASE + path);
};

interface Fixtures {
  /** Whether the speech model may be downloaded, as it is when the extension is installed. */
  model: boolean;
  /** The same for the models of AI translation. */
  translator: boolean;
  context: BrowserContext;
  /** Opens a page, then the popup pointed at it, as a click on the toolbar button would. */
  open: (url: string) => Promise<{ page: Page; popup: Popup }>;
}

/** films.test is this server too, and to a browser a page without https, as localhost is not. */
const rules = (model: boolean, translator: boolean) =>
  [
    'MAP films.test 127.0.0.1',
    ...(model ? [] : ['MAP huggingface.co 127.0.0.1:9']),
    ...(translator ? [] : ['MAP storage.googleapis.com 127.0.0.1:9']),
  ].join(',');

export const test = base.extend<Fixtures>({
  model: [false, { option: true }],
  translator: [false, { option: true }],
  context: async ({ model, translator }, use) => {
    if (FIREFOX) {
      const { context, end } = await launchFirefox(DIST, [
        ...(model ? [] : ['huggingface.co']),
        ...(translator ? [] : ['storage.googleapis.com']),
      ]);
      await use(context);
      await end();
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'tsdb-ext-'));
    // The full Chromium build: the headless shell cannot load extensions.
    const context = await chromium.launchPersistentContext(dir, {
      channel: 'chromium',
      headless: !process.env.HEADED,
      viewport: { width: 1000, height: 700 },
      args: [
        `--disable-extensions-except=${DIST}`,
        `--load-extension=${DIST}`,
        `--host-resolver-rules=${rules(model, translator)}`,
      ],
    });
    await use(context);
    await context.close();
    await rm(dir, { recursive: true, force: true });
  },
  open: async ({ context }, use) => {
    await use(async (url) => {
      const page = await context.newPage();
      await page.goto(url.startsWith('http') || url.startsWith('chrome') ? url : ORIGIN + url);
      if (FIREFOX && url.startsWith('/')) await keepSent(page);
      const popup = await openPopup(context, page.url());
      return { page, popup };
    });
  },
});

export { expect };

export type Popup = Page & { tabId: number };

/** The tab ids open now, read from an extension page. */
export async function tabIds(context: BrowserContext): Promise<number[]> {
  const p = FIREFOX ? await desk(context) : await context.newPage();
  if (!FIREFOX) await goOwn(p, '/worker.html');
  const ids = await p.evaluate(async () =>
    (await chrome.tabs.query({})).map((t) => t.id ?? 0).filter(Boolean),
  );
  if (!FIREFOX) await p.close();
  return ids;
}

/** The popup for the tab showing `url`, or for a tab id when its address is hidden. */
export async function openPopup(context: BrowserContext, url: string | number): Promise<Popup> {
  const popup = (await context.newPage()) as Popup;
  // Any extension page can list the tabs; the popup itself then takes ?tab=.
  const from = FIREFOX ? await desk(context) : popup;
  if (!FIREFOX) await goOwn(popup, '/worker.html');
  popup.tabId =
    typeof url === 'number'
      ? url
      : await from.evaluate(async (u) => {
          const tabs = await chrome.tabs.query({});
          return tabs.find((t) => t.url === u)?.id ?? 0;
        }, url);
  expect(popup.tabId, `a tab for ${url}`).toBeGreaterThan(0);
  const at = `/popup.html?tab=${popup.tabId}`;
  await goOwn(popup, at);
  if (FIREFOX) {
    // From one of its own pages to another, Firefox leaves the test behind, and it does not say
    // that one is closed.
    popup.reload = async () => {
      await goOwn(popup, at);
      return null;
    };
    // Nor are its requests held for one page of its own, but for all they are.
    popup.route = context.route.bind(context);
    popup.unroute = context.unroute.bind(context);
    const close = popup.close.bind(popup);
    popup.close = async () => {
      void close().catch(() => {});
      await popup.context().pages()[0]?.waitForTimeout(300);
    };
  }
  // Before this its buttons do nothing yet, and nothing it shows can be pressed.
  await expect(popup.locator('#boot')).toBeHidden({ timeout: 20_000 });
  return popup;
}

/** The subtitle text drawn in every frame of the tab, read from the content script. */
export async function showing(popup: Popup): Promise<string> {
  return popup.evaluate(async (tabId) => {
    const got = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      injectImmediately: true,
      func: () => globalThis.__tsdb?.showing() ?? '',
    });
    return got.map((g) => g.result ?? '').join('');
  }, popup.tabId);
}

/** The lines of the subtitle that is on the video. */
export async function cuesOn(popup: Popup): Promise<{ start: number; text: string }[]> {
  return popup.evaluate(async (tabId) => {
    const got = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const on = globalThis.__tsdb;
        const vid = on?.scan().loaded?.vid;
        return vid === undefined ? [] : (on?.cues(vid) ?? []);
      },
    });
    return got[0]?.result ?? [];
  }, popup.tabId);
}

/** Moves the loaded subtitle so the line starting at `startMs` is on screen at 0:00. */
export async function alignTo(popup: Popup, startMs: number): Promise<void> {
  await popup.evaluate(
    async ([tabId, ms]) => {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        injectImmediately: true,
        func: (m: number) => {
          globalThis.__tsdb?.offset(m);
        },
        args: [ms],
      });
    },
    [popup.tabId, -(startMs + 50)] as const,
  );
}

/** A subtitle file the suite writes rather than downloads. */
export const SRT = {
  name: 'local.srt',
  mimeType: 'text/plain',
  buffer: Buffer.from(
    '1\n00:00:00,000 --> 00:00:30,000\n<i>Hello</i> from a file\n\n2\n00:00:31,000 --> 00:00:32,000\nSecond\n',
  ),
};

/** Whether the bar over the video can be seen. */
export async function barShown(popup: Popup): Promise<boolean> {
  return popup.evaluate(async (tabId) => {
    const [got] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => globalThis.__tsdb?.barShown() ?? false,
    });
    return got?.result ?? false;
  }, popup.tabId);
}

/** What the label on the video says, or null when there is none. */
export async function barLabel(page: Page): Promise<string | null> {
  return (await label(page))?.name ?? null;
}

const middle = (n: Drawn) => [n.x + n.width / 2, n.y + n.height / 2] as const;

/** The label, which is the button on the page that opens something, and has a menu of ours. */
async function label(page: Page): ReturnType<typeof findLabel> {
  // It is drawn anew with a subtitle, which may be between its being found and measured.
  return findLabel(page).catch(() => findLabel(page));
}

async function findLabel(page: Page) {
  if (FIREFOX) {
    const is = (await drawn(page)).find((n) => n.role === 'button' && n.opens);
    return is
      ? { name: is.name, at: middle(is), box: { x: is.x, y: is.y, width: is.width } }
      : null;
  }
  if (!(await page.locator('tsdb-subtitles').count())) return null;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('Accessibility.enable');
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  const node = nodes.find(
    (n) => n.role?.value === 'button' && n.properties?.some((p) => p.name === 'expanded'),
  );
  let at: readonly [number, number] | null = null;
  let box = { x: 0, y: 0, width: 0 };
  if (node) {
    const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId });
    const [x1 = 0, y1 = 0, , , x3 = 0, y3 = 0] = model.content;
    at = [(x1 + x3) / 2, (y1 + y3) / 2];
    box = { x: x1, y: y1, width: x3 - x1 };
  }
  await cdp.detach();
  return node && at ? { name: String(node.name?.value), at, box } : null;
}

/** Where the label is, from the left. */
export async function barBox(page: Page) {
  const is = await label(page);
  if (!is) throw new Error('no label');
  return is.box;
}

/** Where a button of the menu on the video is, without pointing at anything. */
export async function place(page: Page, name: string) {
  if (FIREFOX) {
    const is = (await drawn(page)).find((n) => n.role === 'button' && n.name === name);
    if (!is) throw new Error(`no button named ${name}`);
    return { x: is.x, y: is.y, width: is.width };
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('Accessibility.enable');
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  const node = nodes.find((n) => n.role?.value === 'button' && n.name?.value === name);
  expect(node, `a button named ${name}`).toBeTruthy();
  const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: node?.backendDOMNodeId });
  await cdp.detach();
  const [x1 = 0, y1 = 0, , , x3 = 0] = model.content;
  return { x: x1, y: y1, width: x3 - x1 };
}

/** Points at the label, which opens the menu. */
export async function openBar(page: Page): Promise<void> {
  const is = await label(page);
  if (!is) return;
  // From beside it, where the menu is not: what is open already would stay open otherwise.
  await page.mouse.move(is.at[0] + 2, is.at[1]);
  // One that has faded takes the mouse from its next frame on.
  await page.waitForTimeout(50);
  await page.mouse.move(...is.at);
  await page.waitForTimeout(100);
}

/** The names of the buttons in the menu on the video. */
export async function barButtons(page: Page): Promise<string[]> {
  await openBar(page);
  return named(page, 'button');
}

/** The names of all of one kind in the box over the video, which no selector reaches. */
export async function named(page: Page, role: string): Promise<string[]> {
  if (FIREFOX) return (await drawn(page)).filter((n) => n.role === role).map((n) => n.name);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Accessibility.enable');
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  await cdp.detach();
  return nodes.filter((n) => n.role?.value === role).map((n) => String(n.name?.value));
}

/**
 * A button in the menu on the video. That lives in a closed shadow root, which no selector
 * reaches, so it is found in the accessibility tree and clicked where it is drawn.
 */
export async function barButton(
  page: Page,
  name: string | RegExp,
  role = 'button',
  /** The last of that name: Close is in the menu too, after the X beside the label. */
  last = false,
): Promise<void> {
  if (role === 'button') await openBar(page);
  if (FIREFOX) {
    const is = (n: Drawn) =>
      n.role === role && (typeof name === 'string' ? n.name === name : name.test(n.name));
    const find = async () => {
      const all = await drawn(page);
      const at = last ? all.map(is).lastIndexOf(true) : all.findIndex(is);
      return { at, node: all[at] };
    };
    await expect
      .poll(async () => (await find()).at, { message: `a ${role} named ${name}`, timeout: 3000 })
      .toBeGreaterThan(-1);
    await drawn(page, { at: (await find()).at });
    // By its name each time: what is written above it comes and goes.
    const { node } = await find();
    if (!node) throw new Error(`${role} ${name} went away`);
    await press(page, middle(node));
    return;
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('Accessibility.enable');
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  const all = nodes.filter((n) => {
    const is = String(n.name?.value);
    return n.role?.value === role && (typeof name === 'string' ? is === name : name.test(is));
  });
  const node = all.at(last ? -1 : 0);
  expect(node, `a ${role} named ${name}`).toBeTruthy();
  // On a small video the menu is scrolled.
  await cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId: node?.backendDOMNodeId });
  const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: node?.backendDOMNodeId });
  const [x1 = 0, y1 = 0, , , x3 = 0, y3 = 0] = model.content;
  const at = [(x1 + x3) / 2, (y1 + y3) / 2] as const;
  await press(page, at);
  await cdp.detach();
}

/** As a viewer does: the mouse is there first, and brings back a bar that has faded. */
async function press(page: Page, at: readonly [number, number]): Promise<void> {
  await page.mouse.move(at[0] + 2, at[1]);
  await page.mouse.move(...at);
  await page.waitForTimeout(100);
  await page.mouse.click(...at);
}

/** What the box over the video says at the moment. */
export async function said(page: Page): Promise<string> {
  if (FIREFOX) return (await named(page, 'StaticText')).join(' | ');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Accessibility.enable');
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  await cdp.detach();
  return nodes
    .filter((n) => n.role?.value === 'StaticText')
    .map((n) => n.name?.value)
    .join(' | ');
}

/** Picks from a list in the menu on the video, as its own list on the screen cannot be reached. */
export async function barChoose(page: Page, name: string, value: string): Promise<void> {
  await openBar(page);
  if (FIREFOX) {
    // Found and chosen at once, as what is around it may come and go; again while it is not there.
    await expect
      .poll(() => drawn(page, { list: name, value }), {
        message: `a list named ${name}`,
        timeout: 3000,
      })
      .not.toEqual([]);
    return;
  }
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('DOM.enable');
  await cdp.send('Accessibility.enable');
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  const node = nodes.find((n) => n.role?.value === 'combobox' && n.name?.value === name);
  expect(node, `a list named ${name}`).toBeTruthy();
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: node?.backendDOMNodeId });
  await cdp.send('Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: `function (v) { this.value = v; this.dispatchEvent(new Event('change')); }`,
    arguments: [{ value }],
  });
  await cdp.detach();
}

export interface Part {
  cls: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The parts of the box over the video whose class fits, with their text and where they are. */
export async function parts(page: Page, cls: RegExp) {
  const found: Part[] = [];
  if (FIREFOX) {
    const all = await drawn(page);
    for (const [i, n] of all.entries()) {
      if (n.role === 'StaticText' || !cls.test(n.cls)) continue;
      const within = (m: Drawn) => m.y >= n.y - 1 && m.y + m.height <= n.y + n.height + 1;
      const text: string[] = [];
      for (const m of all.slice(i + 1)) {
        if (m.role !== 'StaticText') continue;
        if (!within(m)) break;
        text.push(m.name);
      }
      found.push({ ...n, text: text.join('') });
    }
    return found;
  }
  const cdp = await page.context().newCDPSession(page);
  type Node = Awaited<ReturnType<typeof cdp.send<'DOM.getDocument'>>>['root'];
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const textOf = (n: Node): string => n.nodeValue + (n.children ?? []).map(textOf).join('');
  const walk = async (n: Node): Promise<void> => {
    const at = (n.attributes ?? []).indexOf('class');
    const is = at >= 0 ? (n.attributes?.[at + 1] ?? '') : '';
    if (cls.test(is)) {
      const box = await cdp.send('DOM.getBoxModel', { nodeId: n.nodeId }).catch(() => null);
      const [x = 0, y = 0] = box?.model.border ?? [];
      if (box)
        found.push({
          cls: is,
          text: textOf(n),
          x,
          y,
          width: box.model.width,
          height: box.model.height,
        });
      return;
    }
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) await walk(c);
  };
  await walk(root);
  await cdp.detach();
  return found;
}

/** Where the extension's background part can be reached from. */
export async function background(context: BrowserContext): Promise<Pick<Page, 'evaluate'>> {
  if (FIREFOX) return desk(context);
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  return worker as unknown as Pick<Page, 'evaluate'>;
}
