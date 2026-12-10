import { defineConfig, devices } from '@playwright/test';

// Installed Google Chrome by default, locally and in CI: GitHub's Ubuntu runners ship it, so CI
// skips the slow `playwright install --with-deps`. PW_USE_BUNDLED=1 uses Playwright's own
// Chromium instead (install it first with `npx playwright install chromium`).
const useSystemChrome = process.env.PW_USE_BUNDLED !== '1';
// PW_BROWSERS=all adds Firefox and WebKit (install them first with
// `npx playwright install firefox webkit`). Pull request CI runs Chrome only, to save Actions
// minutes; the nightly `cross-browser` job runs the tests tagged @smoke (`npm run test:e2e:smoke`)
// in Firefox and WebKit (issue #118). A few tests need Chromium-only Playwright features and skip
// themselves elsewhere.
const allBrowsers = process.env.PW_BROWSERS === 'all';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45_000,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:8787',
    headless: true,
  },
  projects: [
    { name: 'chrome', use: useSystemChrome ? { channel: 'chrome' } : {} },
    ...(allBrowsers
      ? [
          // 15 s per check, not the default 5 s: on the 2-core CI runner, WebKit's first DuckDB-WASM
          // download and start (about 6 MB) can take longer than 5 s, though it never hangs (#62).
          // Chrome keeps 5 s, so pull request CI and the full suite still catch slowdowns there.
          { name: 'firefox', use: { ...devices['Desktop Firefox'] }, expect: { timeout: 15_000 } },
          { name: 'webkit', use: { ...devices['Desktop Safari'] }, expect: { timeout: 15_000 } },
        ]
      : []),
  ],
  webServer: {
    command: 'npm --workspace @dataopskit/site run preview',
    url: 'http://127.0.0.1:8787/',
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
