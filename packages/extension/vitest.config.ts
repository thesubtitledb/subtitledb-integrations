import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));

// The extension's own suite, run by .github/workflows/extension.yml only; the root
// config leaves packages/extension out so the main CI does not pay for it.
export default defineConfig({
  resolve: {
    alias: [
      { find: '@subtitledb/autosync/beside', replacement: src('autosync/src/beside.ts') },
      { find: '@subtitledb/autosync/server', replacement: src('autosync/src/server.ts') },
      { find: '@subtitledb/autosync', replacement: src('autosync/src/index.ts') },
      { find: '@subtitledb/subbot/listen', replacement: src('subbot/src/listen.ts') },
      { find: '@subtitledb/core/speech', replacement: src('core/src/speech.ts') },
      { find: '@subtitledb/subbot/server', replacement: src('subbot/src/server.ts') },
      { find: '@subtitledb/subbot', replacement: src('subbot/src/index.ts') },
      { find: '@subtitledb/core', replacement: src('core/src/index.ts') },
    ],
  },
  define: { __TARGET__: JSON.stringify('chrome'), __VERSION__: JSON.stringify('0.0.0-test') },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
