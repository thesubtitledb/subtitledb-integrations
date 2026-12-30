/** The same tests in Firefox: `npm run e2e:firefox`, after `node build.mjs firefox`. */
process.env.TARGET = 'firefox';
const { default: config } = await import('./playwright.config.js');

export default {
  ...config,
  // What it checks holds in Chrome alone: see lets() in src/near.ts.
  testIgnore: 'near.spec.ts',
  use: {},
};
