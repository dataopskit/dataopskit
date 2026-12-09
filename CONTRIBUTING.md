# Contributing to DataOpsKit

Thanks for your interest. DataOpsKit is a local-first workbench for data and platform engineers. Every tool runs on the user's machine, with no login and no upload.

## Start here

1. Read **[AGENTS.md](AGENTS.md)**: how the repository is organised and the rules for writing code. They apply to people as well as AI agents.
2. Security problems go through **[SECURITY.md](SECURITY.md)**, never a public issue.
3. Everyone taking part follows the **[code of conduct](CODE_OF_CONDUCT.md)**.

## Ways to help

- **Suggest a tool.** Check the [open issues](https://github.com/dataopskit/dataopskit/issues) first. If it's new, describe the problem, the input (a file, an export, pasted text) and the output you'd expect.
- **Share sample data.** Synthetic or fully anonymized exports (dbt artifacts, query history, Spark event logs, billing files) help build test fixtures. Never share real credentials or company data.
- **Write code.** Pick an open issue, or ask in a new one before starting a tool that has none.

## Development setup

You need Node.js 22 or later, and Google Chrome for the end-to-end tests.

```bash
npm ci
```

- `npm run dev`: the Astro dev server at http://localhost:4321, with hot reload for page and UI work. It skips the Worker security headers and offline build. The DuckDB worker assets are generated only during the build, so use the Worker preview for file imports, SQL and offline checks. Every script that mounts React imports `@vitejs/plugin-react/preamble` first (empty in builds); without it, tool pages throw a React preamble error under `astro dev` (#32). If a dev page shows an old build, an offline copy saved on the same origin is serving it: use the header's offline button to remove it, or DevTools → Application → Clear site data.
- `npm run build && npm --workspace @dataopskit/site run preview`: the site as deployed, served by the local Cloudflare Worker at http://127.0.0.1:8787. No Cloudflare account needed. It uses its own port, so it never shares one with a dev server left running. If a page shows `@vite/client` in the Network tab, you are on the dev server, not the preview. `lsof -nP -iTCP:4321 -iTCP:8787 -sTCP:LISTEN` shows what is running (`node` is the dev server, `workerd` the preview).
- `npm run check`: typecheck, unit tests, build and the Playwright tests (headers, network and offline). Run it before you push.
- `PW_USE_BUNDLED=1 npm run test:e2e`: the Playwright tests on Playwright's own Chromium instead of Chrome. Install it first with `npx playwright install chromium`.
- `PW_BROWSERS=all npm run test:e2e:smoke`: the tests tagged `@smoke` (about a dozen core journeys) in Chrome, Firefox and WebKit. Install the last two first with `npx playwright install firefox webkit`. Tag a test with `{ tag: '@smoke' }` only if it covers a core journey and passes in all three; skip a Chromium-only Playwright feature with `test.skip(browserName !== 'chromium', 'why')`.

A tool lives in `packages/tools/<ID>/`: `tool.ts` (metadata, including the search `keywords` an engineer might type instead of its name), `logic.ts` (pure logic), `ui.tsx` (the React island), `guide.md`, `fixtures/` and `logic.test.ts`. To add one, also list its package in the root `package.json` workspaces and in `apps/site/package.json`, add it to `apps/site/src/lib/registry.ts`, and give it a page at `apps/site/src/pages/tools/<slug>.astro` and an end-to-end test in `tests/e2e/`. NET-01 is the smallest complete example.

**CI minutes are limited.** CI runs on a free GitHub plan. Run `npm run check` locally first, push when the branch is ready rather than after every commit, and open work in progress as a draft pull request: drafts don't run CI until you mark them ready for review. Changes only to root markdown files or `docs/` don't run CI. Merging to `main` doesn't run it either: it runs once a night on `main`, only if `main` changed since its last passing run. Pull requests run the end-to-end tests in Chrome only; those nightly runs also run the `@smoke` tests in Firefox and WebKit.

## Rules every change follows

- **User input never leaves the machine.** No request built from input, no CDNs, no analytics in tools. See the privacy model in [SECURITY.md](SECURITY.md#privacy-model).
- **Never execute user-provided code.** Parse Python, shell, Terraform and other code; never run it. Opening a shared link or importing a file may populate the editor. Running SQL from the editor requires an explicit user action. Execute it only in the local DuckDB-WASM sandbox, with network access, remote reads and extension auto-loading turned off. Never send SQL to a remote system.
- **Render user data as text.** Never `innerHTML`.
- **Pure logic.** Tool logic lives in `logic.ts`, has no DOM access, and comes with fixtures and edge-case tests.
- **Consistent layout.** Follow the [tool layout guide](docs/tool-layout-guide.md): inputs, actions, the result panel, the guide and a checklist before the PR.
- **Honest limits.** Every tool has a short "Limits" box. Mark a tool `beta` only when it works and has tests, and `stable` only when it passes the [release checklist](#release-checklist).
- **Shared links never include input by default.** Identity and secret tools never include it at all.

## Release checklist

A tool is `stable` only when it has all of the following:

- [ ] A synthetic sample ("Try a sample"), and handling for empty, invalid and edge-case input
- [ ] Pure logic with fixture tests, including boundary cases
- [ ] A short "Limits" box
- [ ] A guide: 3–4 steps, 2–3 worked examples, gotchas, a short FAQ and related tools
- [ ] Keyboard accessible, responsive, and readable in light and dark themes
- [ ] No input-derived requests, and only listed same-origin assets load (checked by Playwright); works offline once cached
- [ ] Safe output rendering, and size and time limits
- [ ] Licenses of dependencies reviewed
- [ ] A static HTML title, H1 and guide for search engines, and a sitemap entry

`beta` means the tool works and has tests, but some of these are still open.

## Pull requests

- Keep each PR to one tool or one concern.
- Use the tool ID in the branch name and the PR title, e.g. `feat/ORC-01-cron-lab`.
- Commit messages follow a simple prefix style: `feat:`, `fix:`, `docs:`, `test:`, `chore:`.
- Say what you tested, and how you checked that the tool makes no input-carrying requests.
- Code comments and specs often cite issue or pull request numbers (`#55`), decision IDs (`D-016`) or question IDs (`Q-013`). Numbers up to #193 and all D- and Q- IDs come from the project's private pre-launch tracker and planning notes, so they don't match this repository's issues.
- AI-assisted contributions are welcome. You're responsible for understanding, testing and standing behind every line.

## Deploy (owner only)

The site is one Cloudflare Worker with static assets (`apps/site/wrangler.jsonc`). It is served only at the `dataopskit.com` Custom Domain: `workers_dev` and `preview_urls` are off, so there is no `*.workers.dev` copy. There is no deploy workflow yet; the owner deploys from a clean checkout of `main`:

```bash
npm ci && npm run check
```

```bash
cd apps/site && npx wrangler login && npx wrangler deploy
```

- `npm run check` builds `apps/site/dist` (pages, `_headers`, the offline manifest and the DuckDB files) and tests it; `wrangler deploy` uploads that folder and the Worker. Don't deploy a `dist` from `npm run dev`.
- The first deploy creates the Custom Domain's DNS record and certificate. The `dataopskit.com` zone must be on the same Cloudflare account, and the apex must not already have a CNAME record.
- After deploying, check the live headers: `curl -sI https://dataopskit.com/tools/jwt-inspector/` and `curl -sI https://dataopskit.com/no-such-page/` (status 404) should both show the [security headers](apps/site/worker/security-headers.js), including `Strict-Transport-Security`.
- Keep two zone settings in the Cloudflare dashboard as they are. Cloudflare's defaults can change either one:
  - **Speed → Real user monitoring: disabled.** When it's on, Cloudflare injects its Web Analytics beacon (`static.cloudflareinsights.com`) into every HTML page a browser requests. The CSP blocks it, so each page logs a console error. The local preview doesn't run through Cloudflare, so the tests can't catch this. Check in a real browser: the page should load no script from another origin. `curl` alone isn't enough, because Cloudflare only injects into requests that look like a browser's.
  - **SSL/TLS → Edge Certificates → Always Use HTTPS: on.** Plain HTTP requests then get a 301 redirect to HTTPS.
- To deploy from GitHub Actions later, the owner creates a Cloudflare API token with the "Edit Cloudflare Workers" template, adds it as the `CLOUDFLARE_API_TOKEN` repository secret (plus `CLOUDFLARE_ACCOUNT_ID`), and adds a workflow that runs `npm run check` and then `wrangler deploy`. Contributors never need these.

### Edge analytics and search indexing

1. After the first deployment, open the live homepage and sitemap index over HTTPS. Confirm that the index and the sitemaps it lists return XML. Use the production hostname. [DataOpsKit sitemap index](https://dataopskit.com/sitemap-index.xml)
2. In Cloudflare, select the `dataopskit.com` zone and use aggregate **Page views** under Analytics → HTTP Traffic. Page views count successful HTML responses, so they should be used for the launch baseline. The Free dashboard documents request totals rather than a Page views panel. If the panel lacks Page views, check whether the zone exposes `sum.pageViews` through the GraphQL Analytics API and use only that aggregate. Keep the baseline unset if the metric is unavailable. The privacy disclosure lives on [the About page](https://dataopskit.com/about/). [Cloudflare zone analytics](https://developers.cloudflare.com/analytics/account-and-zone-analytics/zone-analytics/) · [Cloudflare GraphQL examples](https://developers.cloudflare.com/analytics/graphql-api/migration-guides/zone-analytics/)
3. Add `dataopskit.com` as a Domain property in Google Search Console. Add the TXT record shown by Google to the zone apex and verify the property. Submit the live sitemap index from the Sitemaps report and check that Google can read it. [Google domain verification](https://support.google.com/webmasters/answer/9008080#domain_name_provider) · [Google Sitemaps report](https://support.google.com/webmasters/answer/7451001)
4. Add `https://dataopskit.com/` in Bing Webmaster Tools. Verify it using Bing’s DNS CNAME, keeping the verification CNAME DNS-only with flattening off. Submit the same sitemap index and check its status in Bing. [Bing site verification](https://www.bing.com/webmasters/help/add-and-verify-site-12184f8b) · [Bing sitemap submission](https://www2.bing.com/webmasters/help/sitemaps-3b5cf6ed) · [Cloudflare CNAME verification](https://developers.cloudflare.com/dns/manage-dns-records/troubleshooting/cname-domain-verification/)

The site’s measurements use Cloudflare edge counts. Search verification uses DNS, and the app keeps the existing CSP and browser code.

## License

By contributing, you agree that your contributions are licensed under the project's [MIT License](LICENSE).
