# Instructions for AI agents

DataOpsKit is a set of browser tools for data analysts, data engineers and platform engineers. Every tool runs in the user's browser: no login, no backend, no upload. These instructions govern AI agents. Human contributors should start with [CONTRIBUTING.md](CONTRIBUTING.md), which also covers setup, shared coding rules and the release checklist.

## Files

| Path | What it is |
|---|---|
| `apps/site/` | The Astro site: pages, the shared page template, the Cloudflare Worker and its security headers (`worker/`), and the offline service worker (`public/sw.js`) |
| `packages/core/` | The shared tool contract, URL state, the network check, the Trusted Types helper and the live-run hook (`@dataopskit/core/live`) |
| `packages/engines/` | The DuckDB-WASM engine shared by SQL Studio, the file viewer, Data diff and other file tools |
| `packages/config-io/` | YAML and JSON readers and writers that keep exact numbers, shared by SWE-03 and SWE-07 |
| `packages/sql-list/` | SQL list and literal quoting per database, shared by DAT-20 and DAT-21 |
| `packages/charts/` | Shared SVG chart components |
| `packages/ui/` | Small shared React pieces: copy buttons, code blocks, live status and stale notices |
| `packages/tools/<ID>/` | One folder per tool: `tool.ts`, `logic.ts`, `ui.tsx`, `guide.md` and tests. Many also have `fixtures/`, and some a `spec.md` with the tool's detailed rules |
| `tests/e2e/` | Playwright tests: journeys, security headers, network and offline checks |
| [docs/architecture.md](docs/architecture.md) | Tool lifecycle, browser execution and shared packages |
| `docs/tool-layout-guide.md` | How a tool page is laid out, with a checklist to run before the PR. Keep it in step with the page template and the e2e markup checks |
| [docs/testing-guide.md](docs/testing-guide.md) | How to test a tool change: which risks to cover, how to prove a test can fail, and what a reviewer checks |
| [docs/deployment.md](docs/deployment.md) | Owner deployment runbook and manual UX release checklist |
| `docs/spikes/` | Reports on how the DuckDB-WASM engine is delivered and locked down. Factual fixes only |
| `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md` | Public docs. Keep the README short |
| `.github/` | Issue templates, the PR checklist and CI. Keep the PR checklist in step with the rules below and the layout guide |
| `LICENSE` | MIT. Only the owner changes it |

`CLAUDE.md` only imports this file.

## Rules for code

- **User input never leaves the machine.** Tool pages may load only their own pinned, same-origin assets (JS, workers, WASM). No CDNs, no analytics in tools, no request built from input. The privacy model in [SECURITY.md](SECURITY.md#privacy-model) lists the controls, and the Playwright network check enforces them.
- Shared links never include input by default. Identity and secret tools never include it at all (`shareInput: "never"`).
- Tool logic is **pure TypeScript** in `logic.ts`, with no DOM access. `npm run typecheck` checks it against `tsconfig.logic.json`, which has no DOM library.
- Render user data with `textContent` or framework escaping only. Never `innerHTML`. `tests/source-rules.test.ts` checks this and the other code rules it lists.
- Never execute user-provided code (Python, shell, Terraform, remote SQL). Parse declarative files only. SQL runs only in the local DuckDB-WASM sandbox, and only when the user clicks Run.
- Before changing behaviour, read the tool's guide and Limits. Identify the promises affected, including those of other tools that use the same code.
- Fix a bug starting with a test that fails on the old code.
- For stateful tools, test sequences of actions. For parsers, include ambiguous input. Inspect what is actually copied, downloaded and shared. The [testing guide](docs/testing-guide.md) has examples.
- When replacing a test or a wait, show that the new one catches the same failures. If it checks that something never happens, include a failure that arrives late.
- To compare or show a DuckDB value as text, use `textSql` from `@dataopskit/engines/decimal-text`. A plain `CAST(… AS VARCHAR)` writes some decimals as `.25`, which never matches `0.25`.
- Every tool ships with a sample, edge-case tests on synthetic fixtures and a short "Limits" box. Fixtures can be files in the tool's `fixtures/` (the file tools built on DAT-03 share its fixtures) or built in the test, as DBX-07 does. Follow [Adding a tool](CONTRIBUTING.md#adding-a-tool), including the catalog description in `apps/site/src/lib/catalog-copy.ts`; `apps/site/src/lib/tool-contract.test.ts` names any registration step you missed.
- "What's new" is for visitors; Git history is the engineering record. Add an entry for a new tool, a significant capability, or a correction that materially affects results, privacy, reliability or a visitor's ability to finish a task, however small the code change. Group related improvements: extend an entry that isn't released yet rather than adding another. Minor wording, spacing, styling and internal changes don't need an entry. It goes in the same PR as the change: a new file, `apps/site/src/content/changelog/<id>.json`, named after its `id`. It feeds `/changelog/` and the RSS feed. Never delete, rename or merge a released entry, because its `id` is the link and feed ID people already have. Describe only what a visitor can notice, in plain words, and check each claim on the built site. Leave `launch` off, and list in `tools` only the tools the change is about (one that isn't in the launch catalog shows a New badge for 30 days). `pullRequests` is optional: list the PRs you already know, but don't add a commit just to record your own PR's number. Leave `tools` off an entry about the whole site.
- Lay out tool pages as [docs/tool-layout-guide.md](docs/tool-layout-guide.md) describes, and run its checklist before opening the PR.
- Mark a tool `beta` or `stable` only if it works and has tests. `stable` also needs the [release checklist](CONTRIBUTING.md#release-checklist). Don't overstate.
- Cite a source for external claims in guides and specs (pricing, vendor behaviour). Mark anything unverified as unverified.

## Tool IDs

Each tool has a stable ID such as `SQL-04` or `ORC-01`: a category prefix and a number. Never renumber or reuse an ID. A new tool takes the next free number in its category. Use the ID in branch names, commits and PR titles.

Some older comments and specs cite private pre-launch issues (through #193) and decision or question IDs (`D-016`, `Q-013`). Preserve those references. Public issues reuse the numbers, so check context before linking them.

## Workflow

Several agents (Claude, Codex, Antigravity) build and review this repo. Only the owner merges to `main`.

1. **One worktree per agent.** Don't work in the main checkout while other agents are active: `git worktree add ../dataopskit-<agent> -b <branch>`.
2. **Branch names:** `feat/<ID>-<slug>` for tools (e.g. `feat/SNF-01-idle-credits`), `fix/<issue>-<slug>`, `docs/<topic>`.
3. **Claim before you start.** Assign the issue to yourself with a label (`agent:claude`, `agent:codex`, `agent:agy`). Don't start work someone else has claimed.
4. **Pull requests only.** Never commit or push to `main` directly. Open a PR; the owner merges.
5. **Cross-model review, one pass.** A different model from the author reviews each PR, in PR comments. Rotation: Antigravity reviews Claude, Claude reviews Codex, Codex reviews Antigravity. If that reviewer isn't available, any model other than the author can review. Before reading the author's test results, the reviewer works out a failure case from the requirements, tries it, and records what happened and what wasn't checked. An approval names the full commit SHA and covers only that commit; a later commit needs another look. Block only on correctness, security or privacy, factual errors, or the release checklist. Other comments are non-blocking nits; the author may batch them.
6. **Shared code first.** A change to `packages/core`, `packages/engines`, the page template, the test harness, the Worker or the security headers lands as its own small PR before any tool PR relies on it. Tool branches then rebase on `main`.
7. **Never commit work you didn't write.** If your worktree has changes you didn't make, stop and tell the owner.
8. **Hand off in the PR description:** what changed, what you tested (including the network check), the known limits, and what's left.
9. **Save CI minutes.** The repo is on a free GitHub plan with limited Actions minutes. Before you push, test locally to match the change: `npm run verify:tool -- <ID>` for a change to one tool that no other tool imports; one `npm run check` for shared code, CI, several tools or a tool that others import. Changes only to root markdown files or `docs/` need neither (a tool's `guide.md` is part of the tool). Don't repeat a run that already passed on the same code. Run full checks on mains power and one at a time per machine: on battery, or beside another run, the DuckDB engine starts slowly and tests time out. If tests still time out, use fewer workers (`npx vitest run --maxWorkers=5`, `npx playwright test --workers=3`). Push a branch when it's ready rather than after every commit. Open work in progress as a draft PR: drafts don't run CI until marked ready for review. Changes only to root markdown files or `docs/` don't run CI. Merging to `main` doesn't run it either: it runs once a night on `main`, only if `main` changed since its last passing run. Pull requests run typecheck, Vitest, build, the Chrome `@smoke` + security (`foundation.spec.ts`, `trusted-types.spec.ts`) e2e checks, and the browser tests of the tools they change (`scripts/test-changed-tools.mjs`); the nightly run (and "Run workflow") runs the full Chrome e2e suite plus the `@smoke` e2e tests in Firefox and WebKit. Don't re-run a failed job without a reason to think it will pass.
