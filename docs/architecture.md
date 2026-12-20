# How DataOpsKit works

Astro builds a static page for each tool. The Cloudflare Worker serves the page and its [security headers](../apps/site/worker/security-headers.js). The browser handles the data, including file parsing and SQL execution.

```mermaid
flowchart LR
  A[Static tool page] --> B[React interface]
  B --> C[Local TypeScript logic]
  B --> D[DuckDB in a Web Worker]
  C --> E[Results in the tab]
  D --> E
```

## Follow a tool from search to results

1. **Discovery.** The [registry](../apps/site/src/lib/registry.ts) collects tool definitions. Search uses metadata such as names and keywords. Cards use [short descriptions](../apps/site/src/lib/catalog-copy.ts) so the full summary can stay on the tool page.
2. **Page load.** Each [Astro route](../apps/site/src/pages/tools/) uses the [tool layout](../apps/site/src/layouts/ToolLayout.astro) for common controls, limits and help. The tool’s React interface handles interaction.
3. **Execution.** In the [IPv4 CIDR calculator](../packages/tools/NET-01/), follow the input from `ui.tsx` to the pure calculation in `logic.ts`. Small tools can use the [live results pattern](tool-layout-guide.md#live-results). When the last valid answer is stale, users see a warning and cannot copy or send that output.
4. **Larger workloads.** Data Studio, Data diff, Join checker, Duplicate finder and the SCD Type 2 debugger use the [DuckDB-WASM engine](../packages/engines/README.md) in a browser worker. The build verifies pinned files and serves them from the same origin. Opening a sample or shared query fills the SQL editor. Only **Run** executes the user's SQL.

## What survives navigation?

The [service worker](../apps/site/public/sw.js) caches site files when someone enables offline use. Preferences such as favorites persist separately. A [transfer between tools](../packages/core/src/handoff.ts) can put one value in tab storage for the next page to read. See the [privacy model](../SECURITY.md#privacy-model) for expiry, sharing and removal.

## Where to start a change

| Change | Start here | Verify with |
|---|---|---|
| New tool | [Contributor checklist](../CONTRIBUTING.md#adding-a-tool) | [Sample journeys](../tests/e2e/harness/tool-samples.ts) and tool tests |
| Shared controls | [UI package](../packages/ui/) and [layout guide](tool-layout-guide.md) | [Reflow checks](../tests/e2e/reflow.spec.ts) |
| Input handling or network behavior | [Core package](../packages/core/) and [security policy](../SECURITY.md) | [Network and header checks](../tests/e2e/foundation.spec.ts) |
| Offline delivery | [Service worker](../apps/site/public/sw.js) | [Offline test helpers](../tests/e2e/harness/offline.ts) and [release checks](deployment.md#manual-ux-release-checklist) |
