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
          { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
          { name: 'webkit', use: { ...devices['Desktop Safari'] } },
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
