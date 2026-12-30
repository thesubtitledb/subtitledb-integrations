import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, firefox, type Page } from '@playwright/test';

/**
 * The Firefox build in real Firefox. Playwright's own Firefox takes no extension, so this is
 * the installed one (FIREFOX_BIN, or where Mozilla puts it), and the extension goes in through
 * the port its developer tools use, as about:debugging does it.
 */
const ID = 'browser-extension@thesubtitledb.org';
const UUID = '6f1e2d3c-4b5a-4968-8776-655443322110';
export const FIREFOX_BASE = `moz-extension://${UUID}`;

const freePort = () =>
  new Promise<number>((ok, no) => {
    const s = createServer().on('error', no);
    s.listen(0, '127.0.0.1', () => {
      const at = s.address();
      s.close(() => ok(typeof at === 'object' && at ? at.port : 0));
    });
  });

/** Says what the developer tools say to load a temporary add-on: messages as `length:json`. */
function install(port: number, addonPath: string): Promise<void> {
  return new Promise((ok, no) => {
    const s = connect(port, '127.0.0.1').on('error', no);
    const send = (o: object) => {
      const j = Buffer.from(JSON.stringify(o));
      s.write(Buffer.concat([Buffer.from(`${j.length}:`), j]));
    };
    let got: Buffer = Buffer.alloc(0);
    let to = '';
    s.on('data', (d: Buffer) => {
      got = Buffer.concat([got, d]);
      for (;;) {
        const colon = got.indexOf(':');
        const end = colon + 1 + Number(got.subarray(0, Math.max(0, colon)));
        if (colon < 0 || got.length < end) return;
        const m = JSON.parse(String(got.subarray(colon + 1, end)));
        got = got.subarray(end);
        if (m.applicationType) send({ to: 'root', type: 'getRoot' });
        else if (m.addonsActor) {
          to = m.addonsActor;
          send({ to, type: 'installTemporaryAddon', addonPath, openDevTools: false });
        } else if (m.error || (m.from === to && m.addon)) {
          s.end();
          if (m.error) no(new Error(`${m.error}: ${m.message}`));
          else ok();
        }
      }
    });
  });
}

/** A profile of its own with the extension in it. `off` names hosts that do not answer. */
export async function launchFirefox(dist: string, off: string[]) {
  const dir = await mkdtemp(join(tmpdir(), 'tsdb-ext-'));
  const port = await freePort();
  const pac = `function FindProxyForURL(u, h) { return ${JSON.stringify(off)}.indexOf(h) < 0 ? 'DIRECT' : 'PROXY 127.0.0.1:9'; }`;
  const context = await firefox.launchPersistentContext(dir, {
    channel: 'moz-firefox',
    ...(process.env.FIREFOX_BIN ? { executablePath: process.env.FIREFOX_BIN } : {}),
    headless: !process.env.HEADED,
    viewport: { width: 1000, height: 700 },
    // Without the second the extension's own pages cannot be looked into.
    args: [`-start-debugger-server=${port}`],
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
    firefoxUserPrefs: {
      'devtools.debugger.remote-enabled': true,
      'devtools.debugger.prompt-connection': false,
      'devtools.chrome.enabled': true,
      'extensions.webextensions.uuids': JSON.stringify({ [ID]: UUID }),
      'media.autoplay.default': 0,
      'network.dns.localDomains': 'films.test',
      'network.proxy.type': 2,
      'network.proxy.autoconfig_url': `data:application/x-ns-proxy-autoconfig,${encodeURIComponent(pac)}`,
    },
  });
  await install(port, dist);
  return {
    context,
    async end() {
      await context.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    },
  };
}

// ------------------------------------------------------------- the box over the video

/**
 * Opens a page of the extension. As the tab goes over to the extension's process, Firefox leaves
 * out half of the time that there is a page now, and Playwright waits for that for ever. Firefox
 * does answer when it is asked, and then Playwright is told here.
 */
export async function goOwnFirefox(page: Page, path: string): Promise<void> {
  if (page.url() !== 'about:blank') await page.goto('about:blank');
  await page.goto(FIREFOX_BASE + path, { waitUntil: 'commit' });
  const known = () =>
    Promise.race([
      page.evaluate(() => location.protocol).catch(() => ''),
      new Promise<string>((r) => setTimeout(r, 400, '')),
    ]);
  for (let i = 0; i < 30; i++) {
    if ((await known()) === 'moz-extension:') return;
    const { delegate } = (page as unknown as Inside)._connection.toImpl(page);
    const context = delegate._session.sessionId;
    const got = await delegate._session
      .send('script.evaluate', {
        expression: 'location.protocol',
        target: { context },
        awaitPromise: false,
      })
      .catch(() => null);
    if (got?.result?.value === 'moz-extension:')
      delegate._onRealmCreated({ type: 'window', realm: got.realm, context, origin: FIREFOX_BASE });
  }
  throw new Error(`${path} does not open`);
}

/** What Playwright keeps to itself, of which goOwnFirefox() needs this. */
interface Inside {
  _connection: {
    toImpl(page: Page): {
      delegate: {
        _session: {
          sessionId: string;
          send(
            method: string,
            params: object,
          ): Promise<{ realm: string; result?: { value?: unknown } }>;
        };
        _onRealmCreated(realm: object): void;
      };
    };
  };
}

const desks = new WeakMap<BrowserContext, Promise<Page>>();
/** A page of the extension that stays open, from which its own functions can be called. */
export function desk(context: BrowserContext): Promise<Page> {
  let is = desks.get(context);
  if (!is) {
    is = context.newPage().then(async (p) => {
      await goOwnFirefox(p, '/worker.html');
      return p;
    });
    desks.set(context, is);
  }
  return is;
}

const tabs = new WeakMap<Page, number>();
/** The number the extension knows a page's tab by. */
export async function tabOf(page: Page): Promise<number> {
  const known = tabs.get(page);
  if (known) return known;
  const mark = `t${Math.random()}`;
  await page.evaluate((m) => document.documentElement.setAttribute('data-tab', m), mark);
  const id = await (await desk(page.context())).evaluate(async (m) => {
    for (const t of await chrome.tabs.query({})) {
      const got = await chrome.scripting
        .executeScript({
          target: { tabId: t.id ?? 0 },
          injectImmediately: true,
          func: () => document.documentElement.getAttribute('data-tab') ?? '',
        })
        .catch(() => []);
      if (got[0]?.result === m) return t.id ?? 0;
    }
    return 0;
  }, mark);
  await page.evaluate(() => document.documentElement.removeAttribute('data-tab'));
  if (!id) throw new Error(`no tab for ${page.url()}`);
  tabs.set(page, id);
  return id;
}

const kept = new WeakMap<BrowserContext, number>();
/** From now on what this page's part of the extension sends is kept, as a test is not told of it. */
export async function keepSent(page: Page): Promise<void> {
  const tabId = await tabOf(page);
  kept.set(page.context(), tabId);
  await (await desk(page.context())).evaluate(
    async (tabId) =>
      void (await chrome.scripting.executeScript({
        target: { tabId },
        injectImmediately: true,
        func: () => {
          const g = globalThis as { sent?: string };
          const real = fetch;
          globalThis.fetch = (to, init) => {
            if (typeof init?.body === 'string') g.sent = init.body;
            return real(to, init);
          };
        },
      })),
    tabId,
  );
}

/** The last of that. */
export async function lastSent(context: BrowserContext): Promise<string> {
  const tabId = kept.get(context) ?? 0;
  return (await desk(context)).evaluate(async (tabId) => {
    const got = await chrome.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      func: () => (globalThis as { sent?: string }).sent ?? '',
    });
    return got[0]?.result ?? '';
  }, tabId);
}

/** The background page's requests cannot be held by a test: it is given its answers, by address. */
export async function answerBackground(
  context: BrowserContext,
  answers: Record<string, string>,
): Promise<void> {
  await (await desk(context)).evaluate(async (answers) => {
    const its = (await chrome.runtime.getBackgroundPage()) as Window & typeof globalThis;
    const real = its.fetch.bind(its);
    its.fetch = async (to, init) => {
      const url = to instanceof its.Request ? to.url : String(to);
      const [, body] = Object.entries(answers).find(([part]) => url.includes(part)) ?? [];
      return body === undefined ? real(to, init) : new its.Response(body);
    };
  }, answers);
}

export interface Drawn {
  role: string;
  name: string;
  cls: string;
  /** Has a menu that opens. */
  opens: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The one at this place is scrolled to, or this is chosen in the list of that name. */
export type Act = { at: number } | { list: string; value: string };

/**
 * What is in the box over the video, in its order and only what can be seen. Its shadow root is
 * closed, which in Firefox a content script may look into.
 */
export async function drawn(page: Page, act?: Act): Promise<Drawn[]> {
  const tabId = await tabOf(page);
  return (await desk(page.context())).evaluate(
    async ([tabId, act]) => {
      const got = await chrome.scripting.executeScript({
        target: { tabId },
        injectImmediately: true,
        args: [act],
        func: (act: Act | null) => {
          type Open = Element & { openOrClosedShadowRoot: ShadowRoot | null };
          const roles: Record<string, string> = {
            BUTTON: 'button',
            SELECT: 'combobox',
            IMG: 'img',
          };
          const out: Drawn[] = [];
          const nodes: Element[] = [];
          const nameOf = (e: Element): string =>
            e.getAttribute('aria-label') ??
            (e as HTMLSelectElement).labels?.[0]?.textContent?.trim() ??
            (e.textContent?.trim() || e.getAttribute('title') || '');
          const add = (e: Element, role: string, name: string, r: DOMRect) => {
            nodes.push(e);
            out.push({
              role,
              name: name.replace(/\s+/g, ' '),
              cls: e.getAttribute('class') ?? '',
              opens: e.hasAttribute('aria-expanded'),
              x: r.x,
              y: r.y,
              width: r.width,
              height: r.height,
            });
          };
          const walk = (e: Element) => {
            if (e.getAttribute('aria-hidden') === 'true') return;
            if (!e.checkVisibility({ visibilityProperty: true })) return;
            const role =
              e.getAttribute('role') ??
              roles[e.tagName] ??
              (e.tagName === 'INPUT'
                ? ({ search: 'searchbox', range: 'slider', checkbox: 'checkbox' }[
                    (e as HTMLInputElement).type
                  ] ?? 'textbox')
                : 'generic');
            add(e, role, role === 'generic' ? '' : nameOf(e), e.getBoundingClientRect());
            for (const c of e.childNodes) {
              if (c instanceof Element) walk(c);
              else if (c.nodeType === 3 && c.nodeValue?.trim()) {
                const range = document.createRange();
                range.selectNode(c);
                add(e, 'StaticText', c.nodeValue.trim(), range.getBoundingClientRect());
              }
            }
          };
          for (const h of document.querySelectorAll('tsdb-subtitles'))
            for (const c of (h as Open).openOrClosedShadowRoot?.children ?? []) walk(c);
          if (act && 'at' in act) nodes[act.at]?.scrollIntoView({ block: 'nearest' });
          else if (act) {
            const is = out.findIndex((n) => n.role === 'combobox' && n.name === act.list);
            const list = nodes[is] as HTMLSelectElement | undefined;
            if (!list) return [];
            list.value = act.value;
            list.dispatchEvent(new Event('change'));
          }
          return out;
        },
      });
      return (got[0]?.result ?? []) as Drawn[];
    },
    [tabId, act ?? null] as const,
  );
}
