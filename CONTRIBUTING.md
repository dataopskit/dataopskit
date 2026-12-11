# Contributing to DataOpsKit

Thanks for your interest. DataOpsKit is a local-first workbench for data and platform engineers. Every tool runs on the user's machine, with no login and no upload.

## Start here

Read the [code of conduct](CODE_OF_CONDUCT.md). Report security problems privately using [SECURITY.md](SECURITY.md).

## Ways to help

- **Suggest a tool.** Check the [open issues](https://github.com/dataopskit/dataopskit/issues) first. If it's new, describe the problem, the input (a file, an export, pasted text) and the output you'd expect.
- **Share sample data.** Synthetic or fully anonymized exports (dbt artifacts, query history, Spark event logs, billing files) help build test fixtures. Never share real credentials or company data.
- **Write code.** Pick an open issue, or ask in a new one before starting a tool that has none.

## Your first change

1. Find an unclaimed issue or open one to describe your proposal. Claim it by commenting with what you plan to do. If someone is already working on it, coordinate with them first.
2. Fork the repository, clone your fork and branch from the latest upstream `main`. Use `fix/<issue>-<slug>`, `feat/<ID>-<slug>` or `docs/<topic>`. For example, run `git switch -c fix/82-home-search`.
3. Make one focused change. Include regression tests for fixes and use synthetic fixtures. For a new tool, agree on the next unused ID in its category with a maintainer. IDs stay with their tools permanently.
4. Run `npm run check` before pushing to your fork. Open a pull request against `dataopskit/dataopskit:main` and link the issue. A maintainer will review it and the owner merges approved changes.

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
- **Release notes.** For a visible change, add an entry to [the changelog](apps/site/src/content/changelog.json). Omit `launch`, list only the affected tool IDs and fill in `pullRequests` once the PR opens. Skip this for docs, tests, tooling and development-only fixes.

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
- Describe the change, how you tested it, how you verified that requests carry no input, known limits and any follow-up work.
- Keep shared infrastructure changes in their own PR. Wait for that PR to land before rebasing dependent tool changes on `main`.
- Respond to review feedback on the PR. Flag correctness, security, privacy, factual or release-checklist problems before merge. Small style suggestions can wait for a later change.
- Code comments and specs often cite issue or pull request numbers (`#55`), decision IDs (`D-016`) or question IDs (`Q-013`). Numbers up to #193 and all D- and Q- IDs come from the project's private pre-launch tracker and planning notes, so they don't match this repository's issues.
- AI-assisted contributions are welcome. You're responsible for understanding, testing and standing behind every line.

## License

By contributing, you agree that your contributions are licensed under the project's [MIT License](LICENSE).
