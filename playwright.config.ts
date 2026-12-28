import { previewPort } from './tests/preview-port.ts';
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

// Workers reload this config. Inherit the coordinator's choice so all tests
// use this worktree's Wrangler. Fail closed if another listener wins the port.
const port = await previewPort(process.env.PW_PORT);
process.env.PW_PORT = port;
const origin = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45_000,
  fullyParallel: false,
  // Locally, cap workers at 4 so a full run on a multi-core machine doesn't starve Wrangler and
  // headless Chrome; keep CI's default unchanged and allow CLI --workers=N to override.
  ...(process.env.CI ? {} : { workers: 4 }),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.GITHUB_STEP_SUMMARY || process.env.DOK_TEST_SUMMARY
    ? [['list'], ['./tests/timing-report.ts']] : [['list']],
  use: {
    baseURL: origin,
    headless: true,
  },
  projects: [
    // On CI, 15 s per check, not the default 5 s: Wrangler 4.177's dev server sends the DuckDB-WASM
    // engine to a browser more slowly than 4.171 did, which took many first starts there past 5 s.
    // Locally Chrome keeps 5 s, so a run on your own machine still catches slowdowns.
    {
      name: 'chrome',
      use: useSystemChrome ? { channel: 'chrome' } : {},
      ...(process.env.CI ? { expect: { timeout: 15_000 } } : {}),
    },
    ...(allBrowsers
      ? [
          // 15 s per check, not the default 5 s: on the 2-core CI runner, WebKit's first DuckDB-WASM
          // download and start (about 6 MB) can take longer than 5 s, though it never hangs (#62).
          { name: 'firefox', use: { ...devices['Desktop Firefox'] }, expect: { timeout: 15_000 } },
          { name: 'webkit', use: { ...devices['Desktop Safari'] }, expect: { timeout: 15_000 } },
        ]
      : []),
  ],
  webServer: {
    command: `npm --workspace @dataopskit/site exec -- wrangler dev --port ${port} --ip 127.0.0.1 --no-show-interactive-dev-session`,
    url: `${origin}/`,
    reuseExistingServer: false,
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
