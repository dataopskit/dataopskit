# Contributing to DataOpsKit

Thanks for your interest. DataOpsKit is a local-first workbench for data analysts, data engineers and platform engineers. Every tool runs on the user's machine, with no login and no upload.

## Start here

Read the [code of conduct](CODE_OF_CONDUCT.md). Report security problems privately using [SECURITY.md](SECURITY.md).

## Ways to help

- **Suggest a tool.** Check the [open issues](https://github.com/dataopskit/dataopskit/issues) first. If it's new, describe the problem, the input (a file, an export, pasted text) and the output you'd expect.
- **Share sample data.** Synthetic exports (dbt artifacts, query history, Spark event logs, billing files) help build test fixtures. Only share data you generated from scratch.
- **Write code.** Pick an open issue, or ask in a new one before starting a tool that has none.

## Your first change

1. Find an unclaimed issue or open one to describe your proposal. Claim it by commenting with what you plan to do. If someone is already working on it, coordinate with them first.
2. Fork the repository, clone your fork and branch from the latest upstream `main`. Use `fix/<issue>-<slug>`, `feat/<ID>-<slug>` or `docs/<topic>`.
3. Make one focused change. Include regression tests for fixes and use synthetic fixtures. For a new tool, agree on the next unused ID in its category with a maintainer. IDs stay with their tools permanently.
4. Run the [local checks that match your change](#what-to-run-before-you-push) before pushing to your fork. Open a pull request against `dataopskit/dataopskit:main` and link the issue. A maintainer will review it and the owner merges approved changes.

## Development setup

We recommend **Node.js 24** with npm to match CI. The [locked Astro version](package-lock.json) requires at least Node.js 22.23.4 and npm 9.6.5. Install Chrome for end-to-end tests, or use the Chromium option below. From a new terminal, replace `YOUR-USERNAME` and the example branch name with your own.

```bash
git clone https://github.com/YOUR-USERNAME/dataopskit.git
cd dataopskit
git remote add upstream https://github.com/dataopskit/dataopskit.git
git fetch upstream
git switch -c docs/first-change upstream/main
npm ci
```

The first build or engine test needs network access to download DuckDB extensions. The [engine package](packages/engines/README.md) checks SHA-256 hashes and caches the files in `packages/engines/vendor/`. Keep the cache out of Git.

| Goal | Command | What to expect |
|---|---|---|
| Edit pages and UI | `npm run dev` | Astro hot reload at http://localhost:4321 |
| Test imports, SQL, security headers or offline use | `npm run build && npm --workspace @dataopskit/site run preview` | Local Worker at http://127.0.0.1:8787 without a Cloudflare account |
| Check one tool | `npm run verify:tool -- DAT-21` | Typecheck, tool and contract tests, a fresh build, selected browser journeys, registration, markup, light and dark reflow, network and security checks |
| Check everything | `npm run check` | Typecheck, unit tests, build and Playwright, including network and offline checks |

GitHub Actions adds a timing report to the run summary for each Vitest and Playwright invocation. To collect the same report locally, set `DOK_TEST_SUMMARY` to a writable file, for example `DOK_TEST_SUMMARY=/tmp/dataopskit-timing.md npm run check` on macOS or Linux. Each run appends the ten slowest tests, totals by file and the first error for each retried test. Totals include all attempts and can exceed elapsed time when workers run in parallel. Local runs keep their usual retry settings.

### Local troubleshooting

- **Missing DuckDB files or headers.** Use the Worker preview. The build generates engine assets and the offline manifest. Seeing `@vite/client` in Network means you're on the dev server.
- **Old page after a rebuild.** Choose **Offline → Remove offline copy** on that origin and reload.
- **React preamble error in development.** Import `@vitejs/plugin-react/preamble` first in any script that mounts React.
- **No Chrome installed.** Run `npx playwright install chromium` once, then `PW_USE_BUNDLED=1 npm run check`.
- **More than one worktree.** Playwright starts its own Worker preview on a free loopback port. To choose a port, use `PW_PORT=8797 npm run verify:tool -- DAT-21`. An occupied port fails the run. The manual preview stays on 8787.
- **Cross-browser testing.** After building, run `npx playwright install firefox webkit` and `PW_BROWSERS=all npm run test:e2e:smoke`. Reserve `@smoke` for core journeys that work across all three browsers. If a check relies on a Chromium-only Playwright feature, isolate it in a separate test and use `test.skip(browserName !== 'chromium', 'Explain why this requires Chromium')` there.

### Adding a tool

Start with [NET-01](packages/tools/NET-01/) and the [architecture overview](docs/architecture.md).

1. Agree on a permanent ID. In `packages/tools/<ID>/tool.ts`, define the slug, search keywords, `related` (one to four live tool IDs), limits, sharing policy and status.
2. Write pure logic in `logic.ts`, add synthetic fixtures and boundary tests in `logic.test.ts`, then build `ui.tsx` and write `guide.md`.
3. Register the workspace in [package.json](package.json) and its dependency in [apps/site/package.json](apps/site/package.json). Run `npm install` from the root and include the updated lockfile.
4. Add the tool to the [registry](apps/site/src/lib/registry.ts) and create `apps/site/src/pages/tools/<slug>.astro`. Add a complete sentence ending in a period to [catalog-copy.ts](apps/site/src/lib/catalog-copy.ts) (85 characters maximum).
5. Register the expected sample result in the [test harness](tests/e2e/harness/tool-samples.ts) and tests in [tests/e2e/](tests/e2e/). Follow the [layout checklist](docs/tool-layout-guide.md).
   [Tool test selection](scripts/tool-tests.mjs) discovers `<id>.spec.ts` and `<id>-*.spec.ts` (lowercase). Add exceptions there and check them in [the mapping tests](tests/tool-tests.test.ts).
6. Link the live tool in the [README](README.md#tools) and add release notes as described below.

`npm test` checks that steps 3 to 6 registered the tool everywhere ([tool-contract.test.ts](apps/site/src/lib/tool-contract.test.ts), and [catalog-copy.test.ts](apps/site/src/lib/catalog-copy.test.ts) for the card sentence), and names the file for anything missing. It doesn't check your e2e tests.

### What to run before you push

- **One tool that no other tool imports:** `npm run verify:tool -- <ID>`.
- **Shared code, CI, several tools, or a tool that others import (such as DAT-03 or NET-01):** `npm run check`, once. `verify:tool` doesn't test the tools that import the one you name.
- **Only root Markdown or `docs/`:** neither. A tool's `guide.md` is part of the tool, so check that tool.

You don't need to repeat a run that already passed on the same code.

For what to test and how to show that a test can fail, see the [testing guide](docs/testing-guide.md).

### Checking what the tests catch

`npm run mutate -- DBX-07` makes about a thousand small deliberate bugs in a tool's logic, one at a time, and lists those that no unit test notices. It covers DAT-07, DAT-18 and DBX-07, takes from half a minute to five minutes, and isn't part of CI. It keeps most of the processor busy, so don't run it beside a full check. Install its packages once with `npm ci --prefix scripts/mutation`.

It measures your last commit in a temporary copy, so commit first. After adding tests, `npm run mutate -- DBX-07 --survivors` tries only the bugs that got through last time. That can't show whether you lost a test, so do a full run if you changed or removed one. Results go to `tmp/mutation/<ID>/`, which Git ignores: `summary.json`, `survivors.txt` and the full `mutation.json`.

Use the list to find behaviour that no test covers. Don't aim for 100%: some of these bugs can't change a result.

### Continuous integration

Push when your branch is ready. Draft PRs and changes confined to root Markdown or `docs/` skip CI. Ready PRs run typecheck, unit tests, the build and Chrome smoke and security checks, plus the browser tests of each tool you changed and of the tools that import it. A PR that reaches more than 10 tools runs only the shared checks for them. The nightly run checks changed `main` revisions with the full Chrome suite and smoke tests in Firefox and WebKit.

## Rules every change follows

- **User input never leaves the machine.** No request built from input, no CDNs, no analytics in tools. See the privacy model in [SECURITY.md](SECURITY.md#privacy-model).
- **Never execute user-provided code.** Parse Python, shell, Terraform and other code; never run it. Opening a shared link or importing a file may populate the editor. Running SQL from the editor requires an explicit user action. Execute it only in the local DuckDB-WASM sandbox, with network access, remote reads and extension auto-loading turned off. Never send SQL to a remote system.
- **Render user data as text.** Never `innerHTML`.
- **Pure logic.** Tool logic lives in `logic.ts`, has no DOM access, and comes with fixtures and edge-case tests.
- **Consistent layout.** Follow the [tool layout guide](docs/tool-layout-guide.md): inputs, actions, the result panel, the guide and a checklist before the PR.
- **Honest limits.** Every tool has a short "Limits" box. Mark a tool `beta` only when it works and has tests, and `stable` only when it passes the [release checklist](#release-checklist).
- **Shared links never include input by default.** Identity and secret tools never include it at all.
- **Release notes.** Add an entry to [the changelog](apps/site/src/content/changelog/) for a new tool, a significant capability, or a correction that materially affects results, privacy, reliability or a visitor's ability to finish a task. Group related improvements: extend an entry that isn't released yet rather than adding another. Minor wording, spacing, styling and internal changes don't need one. An entry is a new file named after its `id`; describe what changed for the visitor in plain words. Omit `launch`, and list only the affected tool IDs, or none for the whole site. `pullRequests` is optional; there's no need for a follow-up commit to add your own. Never delete, rename or merge a released entry: links and feed readers use its `id`.

## Release checklist

A tool is `stable` only when it has all of the following:

- [ ] A synthetic sample ("Try a sample"), and handling for empty, invalid and edge-case input
- [ ] Pure logic with fixture tests, including boundary cases
- [ ] A short "Limits" box
- [ ] A guide: 3–4 steps, at least two worked examples, gotchas, a short FAQ and related tools
- [ ] Keyboard accessible, responsive, and readable in light and dark themes
- [ ] No input-derived requests, and only listed same-origin assets load (checked by Playwright); works offline once cached
- [ ] Safe output rendering, and size and time limits
- [ ] Licenses of dependencies reviewed
- [ ] A static HTML title, H1 and guide for search engines, and a sitemap entry

Ticking a box needs evidence, not only a passing run. For each of these that applies to the tool, say what you checked and on which commit:

- **Accuracy:** results compared with values worked out independently of the tool's code.
- **Interaction:** sequences such as editing a sample and then adding a file, or cancelling and retrying.
- **Privacy:** what copied links, browser storage, downloads and requests actually contain, hidden inputs included.
- **Resource limits:** input at the limit and just over it, and small input that expands into a lot of work.
- **Known limitations:** anything unchecked or unsupported, stated in the "Limits" box if it affects a visitor.

A later change to a `stable` tool, or to code it shares, means checking the affected points again for that tool. The owner decides when a tool's status changes.

`beta` means the tool works and has tests, but some of these are still open.

## Pull requests

- Keep each PR to one tool or one concern.
- Use the tool ID in the branch name and the PR title, e.g. `feat/ORC-01-cron-lab`.
- Commit messages follow a simple prefix style: `feat:`, `fix:`, `docs:`, `test:`, `chore:`.
- Describe the change, how you tested it, how you verified that requests carry no input, known limits and any follow-up work.
- Keep shared infrastructure changes in their own PR. Wait for that PR to land before rebasing dependent tool changes on `main`.
- Respond to review feedback on the PR. Flag correctness, security, privacy, factual or release-checklist problems before merge. Small style suggestions can wait for a later change.
- Code comments and specs often cite issue or pull request numbers (`#55`), decision IDs (`D-016`) or question IDs (`Q-013`). Some older references through #193 point to the private pre-launch tracker. Public issues reuse those numbers. Check the context before linking them and preserve historical references.
- AI-assisted contributions are welcome. You're responsible for understanding, testing and standing behind every line.

## License

By contributing, you agree that your contributions are licensed under the project's [MIT License](LICENSE).
