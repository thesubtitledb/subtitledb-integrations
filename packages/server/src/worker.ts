/** SubBot's worker, in a thread of Node. */
import { parentPort } from 'node:worker_threads';
import './browser.js';
import '@subtitledb/subbot/worker';

parentPort?.on('message', (data) => self.onmessage?.({ data } as MessageEvent));
