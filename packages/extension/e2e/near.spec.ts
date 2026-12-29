import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { build } from 'esbuild';

/**
 * near.ts in a world of its own in the page, as a content script has. The hosts are on this
 * computer, and the page says it is elsewhere.
 */
type Says = 'when asked' | 'never';
const servers: Server[] = [];
async function serve(says: Says) {
  const asked: {
    origin?: string | undefined;
    range?: string | undefined;
    method?: string | undefined;
  }[] = [];
  const server = createServer((q, r) => {
    if (q.url === '/sw.js') {
      r.setHeader('content-type', 'text/javascript');
      return r.end(`onactivate = (e) => e.waitUntil(clients.claim());
        onfetch = (e) => { if (/m3u8/.test(e.request.url)) e.respondWith(new Response('forged')); };`);
    }
    if (q.url === '/') {
      r.setHeader('content-type', 'text/html');
      return r.end('<p>a page</p>');
    }
    asked.push({ origin: q.headers.origin, range: q.headers.range, method: q.method });
    if (says === 'when asked' && q.headers.origin)
      r.setHeader('access-control-allow-origin', q.headers.origin);
    r.end('#EXTM3U');
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  servers.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}
test.afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

test('only a host that lets the page read it is allowed, whatever a service worker says', async ({
  page,
}) => {
  const [site, open, shut] = await Promise.all([
    serve('never'),
    serve('when asked'),
    serve('never'),
  ]);
  await page.goto(site.url);
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js');
    await new Promise<void>((ok) => {
      if (navigator.serviceWorker.controller) ok();
      else navigator.serviceWorker.addEventListener('controllerchange', () => ok());
    });
  });
  // The page's own requests are answered by its service worker, for the shut host too.
  const forged = await page.evaluate(async (url) => {
    const text = await (await fetch(url)).text();
    const [entry] = performance.getEntriesByName(url) as PerformanceResourceTiming[];
    return [text, entry?.responseStatus];
  }, `${shut.url}/a.m3u8`);
  expect(forged).toEqual(['forged', 200]);
  expect(shut.asked).toEqual([]);

  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../src/near.ts', import.meta.url))],
    bundle: true,
    format: 'iife',
    globalName: 'near',
    write: false,
  });
  const cdp = await page.context().newCDPSession(page);
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const { executionContextId: contextId } = await cdp.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: 'content script',
  });
  const urls = [open, shut].map((s) => `${s.url}/a.m3u8`);
  const { result } = await cdp.send('Runtime.evaluate', {
    contextId,
    awaitPromise: true,
    expression: `${outputFiles[0]?.text}
      near.allowedNear('https://example.com', { readyState: 0, currentSrc: '' }, ${JSON.stringify(urls)})`,
  });
  expect(result.value).toBe(new URL(open.url).host);
  // As they were asked: in the page's name, and without asking first whether they may be.
  const once = { origin: site.url, range: 'bytes=0-0', method: 'GET' };
  expect(open.asked).toEqual([once]);
  expect(shut.asked).toEqual([once]);
});
