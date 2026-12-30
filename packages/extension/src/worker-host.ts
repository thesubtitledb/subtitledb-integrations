/**
 * worker.html: the hidden frame ai.ts puts in the page to run SubBot's workers in the
 * extension's own origin. One real worker per MessageChannel it is handed.
 *
 * The page can see this frame and post to it, so a spawn is honoured only with a token
 * the content script sent first through chrome.runtime, which the page cannot reach.
 * Without that check a page could drive a worker that fetches with the extension's
 * host access.
 */
import { startWorker } from './start-worker.js';

const tokens = new Set<string>();

chrome.runtime.onMessage.addListener((m, _sender, reply) => {
  const msg = m as { type?: unknown; token?: unknown } | null;
  if (msg?.type !== 'tsdb-token' || typeof msg.token !== 'string') return false;
  tokens.add(msg.token);
  reply(true);
  return false;
});

addEventListener('message', (e: MessageEvent) => {
  const d = e.data as {
    tsdb?: unknown;
    token?: unknown;
    near?: unknown;
    translates?: unknown;
  } | null;
  const port = e.ports[0];
  if (d?.tsdb !== 'spawn' || typeof d.token !== 'string' || !tokens.has(d.token) || !port) return;
  const near = typeof d.near === 'string' ? d.near : '';
  startWorker({ near, translates: Boolean(d.translates) }, port);
});
