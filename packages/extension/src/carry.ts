/**
 * The workers in Firefox, which run in the background page. To Firefox a frame of ours is part of
 * the page it is in: it is not told what the extension says, has no decoder where the page has no
 * https, and is not let in where the page forbids it. They are spoken to over the extension's own
 * messaging, which copies what it carries and takes no port along: the one that a player's sound
 * comes over is carried message by message.
 */
import { ask } from './shared.js';
import { type Start, startWorker } from './start-worker.js';

const NAME = 'tsdb-worker';
/** The background page ends when nothing was asked of it for 30 seconds. */
const AWAKE_MS = 10_000;

type Said =
  | ({ k: 'start' } & Start)
  /** For the worker. `fed`: its source has a port. */
  | { k: 'm'; m: unknown; fed?: boolean }
  /** Over that port, either way. */
  | { k: 'p'; m: unknown }
  | { k: 'e'; message: string }
  | { k: 't' };
type ToWorker = { k: 'm'; m: unknown; t?: Transferable[] } | { k: 't' };

/** In the page: `port` is the end that a frame would have had. */
export function carry(start: Start, port: MessagePort): void {
  const far = chrome.runtime.connect({ name: NAME });
  const say = (x: Said) => far.postMessage(x);
  const awake = setInterval(() => void ask('tsdb-awake', {}).catch(() => {}), AWAKE_MS);
  let fed: MessagePort | undefined;
  say({ k: 'start', ...start });
  port.onmessage = ({ data }: MessageEvent<ToWorker>) => {
    if (data.k === 't') {
      clearInterval(awake);
      fed?.close();
      port.close();
      return far.disconnect();
    }
    fed = data.t?.find((x) => x instanceof MessagePort);
    if (!fed) return say({ k: 'm', m: data.m });
    fed.onmessage = (e) => say({ k: 'p', m: e.data });
    const init = data.m as { source: object };
    say({ k: 'm', m: { ...init, source: { ...init.source, port: null } }, fed: true });
  };
  far.onMessage.addListener((x) => {
    const said = x as Said;
    if (said.k === 'p') fed?.postMessage(said.m);
    else port.postMessage(said);
  });
  far.onDisconnect.addListener(() => {
    clearInterval(awake);
    port.postMessage({ k: 'e', message: 'the worker ended' } satisfies Said);
  });
}

/** In the background page. Only this extension's own scripts can connect to it. */
export function takeCarried(): void {
  chrome.runtime.onConnect.addListener((far) => {
    if (far.name !== NAME) return;
    const { port1, port2 } = new MessageChannel();
    const say = (x: Said) => far.postMessage(x);
    let fed: MessagePort | undefined;
    port1.onmessage = (e: MessageEvent<Said>) => say(e.data);
    far.onMessage.addListener((x) => {
      const said = x as Said;
      if (said.k === 'start') startWorker(said, port2);
      else if (said.k === 'p') fed?.postMessage(said.m);
      else if (said.k === 'm' && said.fed) {
        const own = new MessageChannel();
        fed = own.port1;
        fed.onmessage = (e) => say({ k: 'p', m: e.data });
        const init = said.m as { source: object };
        const m = { ...init, source: { ...init.source, port: own.port2 } };
        port1.postMessage({ k: 'm', m, t: [own.port2] } satisfies ToWorker, [own.port2]);
      } else port1.postMessage(said);
    });
    far.onDisconnect.addListener(() => {
      port1.onmessage = null;
      port1.postMessage({ k: 't' } satisfies ToWorker);
    });
  });
}
