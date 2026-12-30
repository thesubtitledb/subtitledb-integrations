/** Starts one of SubBot's workers, or the translator, in the extension's own origin. */
export interface Start {
  /** What it may read in the viewer's own network: guard.ts. */
  near: string;
  translates: boolean;
}

/** `port` is what it is spoken to over. */
export function startWorker({ near, translates }: Start, port: MessagePort): void {
  const worker = translates
    ? new Worker('mt-worker.js')
    : new Worker('subbot-worker.js', { type: 'module', name: near });
  worker.onmessage = (ev) => port.postMessage({ k: 'm', m: ev.data });
  worker.onerror = (ev) => {
    ev.preventDefault();
    port.postMessage({ k: 'e', message: ev.message || 'the worker failed' });
  };
  port.onmessage = (ev) => {
    const x = ev.data as { k: string; m?: unknown; t?: Transferable[] };
    if (x.k === 'm') worker.postMessage(x.m, x.t ?? []);
    else if (x.k === 't') {
      worker.terminate();
      port.close();
    }
  };
}
