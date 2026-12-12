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

// PW_PORT=8797 runs the tests on their own port, against a server started for this run. The default
// port reuses a server that is already up, which is handy with one checkout; with two worktrees it
// can silently test the other one's build. Any free port works.
const ownPort = process.env.PW_PORT;
if (ownPort !== undefined && !(/^\d+$/.test(ownPort) && Number(ownPort) >= 1024 && Number(ownPort) <= 65535)) {
  throw new Error(`PW_PORT must be a port number from 1024 to 65535, not "${ownPort}".`);
}
const origin = `http://127.0.0.1:${ownPort ?? 8787}`;

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45_000,
  fullyParallel: false,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL: origin,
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
    command: ownPort
      ? `npm --workspace @dataopskit/site exec -- wrangler dev --port ${ownPort} --ip 127.0.0.1 --no-show-interactive-dev-session`
      : 'npm --workspace @dataopskit/site run preview',
    url: `${origin}/`,
    reuseExistingServer: !process.env.CI && !ownPort,
    timeout: 60_000,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});
