/** build.mjs puts this before anything else in the worker, whose name is what allowedNear() said. */
import { farFetch } from './near.js';

globalThis.fetch = farFetch(self.name, globalThis.fetch.bind(globalThis));
