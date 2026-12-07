# Q-009 spike: DuckDB-WASM delivery on Cloudflare

Issue #1 · Decision context: D-019, D-023 · Author: Claude · 2026-12-03

> **Status:** verified **locally**, in Cloudflare's own runtime (`wrangler dev`, workerd), and **on Cloudflare's edge**, from a deployed `*.workers.dev` preview on 2026-12-03. Both runs used headless Chrome 156. Every check passed in both. See [Verified on Cloudflare's edge](#verified-on-cloudflares-edge).

## Answer

| Question | Result |
|---|---|
| Version to pin | **`@duckdb/duckdb-wasm` 1.32.0**, the latest stable release (published 2025-12-16), which reports DuckDB core **v1.4.3**. npm's `latest` tag points to a dev build (`1.33.1-dev57.0`); don't use dev builds. |
| Bundle | **`eh`** (WebAssembly exception handling, supported by current Chrome, Firefox and Safari). `mvp` only matters for old browsers. `coi` needs cross-origin isolation (COOP + COEP) for threads, which we don't need yet. |
| Fits the 25 MiB per-file limit? | **No, not raw.** Every `.wasm` is 32–39 MiB. **Yes, compressed**: `eh` is 4.95 MiB with brotli and 7.29 MiB with gzip. |
| Delivery route that worked | **Workers Static Assets + a Worker that runs first.** Upload `duckdb-eh.wasm.br` and `.gz` as assets. The Worker answers `/duckdb/duckdb-eh.wasm` with the pre-compressed body, `Content-Encoding: br` (or `gzip`), `Content-Type: application/wasm` and `encodeBody: "manual"`. Everything stays same-origin. **R2 is not needed.** |
| Security headers on every path | **Yes.** The same Worker sets the headers on HTML, JS, the DuckDB worker script and the `.wasm`. That covers the "a worker gets its CSP from its own response" problem. |
| Sandbox for user SQL | **Works.** The lockdown sequence below blocks remote reads, extension loading, remote `ATTACH`, files outside the allowed folder, and any attempt to undo the settings. |

## Sizes (MiB)

| Version | File | Raw | gzip -9 | brotli 11 |
|---|---|---:|---:|---:|
| 1.32.0 | `duckdb-eh.wasm` | 32.66 | 7.29 | 4.83–4.95* |
| 1.32.0 | `duckdb-mvp.wasm` | 37.54 | 8.29 | 5.42 |
| 1.32.0 | `duckdb-coi.wasm` | 32.39 | 7.35 | 4.92 |
| 1.32.0 | `duckdb-browser-eh.worker.js` | 0.74 | 0.18 | 0.15 |
| 1.33.1-dev57.0 | `duckdb-eh.wasm` | 34.25 | 7.68 | 5.07 |
| 1.33.1-dev57.0 | `duckdb-mvp.wasm` | 39.41 | 8.75 | 5.71 |
| 1.33.1-dev57.0 | `duckdb-coi.wasm` | 33.99 | 7.75 | 5.15 |

\* 4.83 from the `brotli` CLI, 4.95 from Node's zlib as used by `build.mjs`.
The SHA-256 of the 1.32.0 `duckdb-eh.wasm` is `4c221bfa59c11f24dbd750e70c90b9252eca6eec5633936e6a2ec766e55fd879`.

A first visit downloads **5.18 MiB**, measured on the edge. The wasm is 4.95 MiB of that. The DuckDB worker script (0.74 MiB raw) and the page bundle with Apache Arrow (0.22 MiB raw) are compressed by Cloudflare to 0.18 and 0.05 MiB.

## Verified locally

**Headers** (`curl -I` against `wrangler dev`). `/`, `/app.js`, `/duckdb/duckdb-browser-eh.worker.js` and `/duckdb/duckdb-eh.wasm` all return:

```text
Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
```

**The `.wasm` response:**
- With `Accept-Encoding: br`, it returns `Content-Encoding: br` and 5,186,702 bytes. Decompressed, the file matches the SHA-256 above.
- With `Accept-Encoding: identity`, the runtime decompressed it on the fly and returned the raw 34,242,586-byte file, with the same SHA-256. So clients that refuse compression still work, and the Worker's `406` branch is effectively unreachable.

**Browser checks** (`node check.mjs`: headless Chrome 156 via `playwright-core`; also run in Claude's browser pane):

| Check | Result |
|---|---|
| Engine starts from same-origin files (about 0.8 s, local) | PASS |
| `SELECT version()` | PASS, v1.4.3 |
| Query a registered CSV (4 rows, sum 2,166,600) | PASS |
| Remote `read_csv('https://…')` **before** lockdown | PASS: blocked by CSP `connect-src` |
| Remote `read_csv('https://…')` **after** lockdown | PASS: blocked by DuckDB, which makes no request at all |
| File registered in `/user/` before lockdown, then read | PASS |
| File registered in `/user/` **after** lockdown, then read | PASS |
| File registered **outside** `/user/`, then read | PASS: blocked |
| A user-picked CSV (registered as a file handle under `/user/`) | PASS, 3 rows |
| `SET enable_external_access = true` after the lock | PASS: blocked |
| `SET autoload_known_extensions = true` after the lock | PASS: blocked |
| `LOAD httpfs` | PASS: blocked |
| `ATTACH 'https://…'` | PASS: blocked |
| `INSTALL httpfs` | Returns without error, but makes **no network request**: no request to an extension repository appears in the browser log |
| CSP violations seen by the page | none |

**Network evidence** (every request the browser made, including from DuckDB's worker):

```text
GET  document    http://127.0.0.1:8787/
GET  stylesheet  http://127.0.0.1:8787/style.css
GET  script      http://127.0.0.1:8787/app.js
GET  fetch       http://127.0.0.1:8787/duckdb/manifest.json
GET  script      http://127.0.0.1:8787/duckdb/duckdb-browser-eh.worker.js
GET  fetch       http://127.0.0.1:8787/duckdb/duckdb-eh.wasm
HEAD xhr         https://example.com/data.csv      ← the deliberate pre-lockdown test; failed with "csp"
```

No request had a body. The server log also shows `GET /favicon.ico 404`, which Chrome requests on its own; the real site should ship a favicon.

## Design rules for the foundation (#2) and Data Studio

1. **Lock the engine at startup, before any user input**:
   ```sql
   SET autoinstall_known_extensions = false;
   SET autoload_known_extensions = false;
   SET allowed_directories = ['/user/'];
   SET enable_external_access = false;
   SET lock_configuration = true;
   ```
   After this, user SQL can't undo any of it.

   **Consequence (found after review, 2026-12-03): only CSV is readable.** The pinned `duckdb-eh.wasm` includes only `core_functions`. `parquet`, `json`, `icu` and `avro` are separate extensions, so with this lockdown applied at startup:
   - `read_parquet` and `read_json` fail with `Catalog Error`.
   - `AT TIME ZONE` fails.

   This was checked with DuckDB-WASM's Node build, which loads the same wasm file. Loading the needed extensions same-origin before the lock is tracked in #6 (Q-013).
2. **Register user files only under the virtual `/user/` folder.** With external access off, DuckDB refuses every other path, including registered files with bare names like `sample.csv`. Files added after the lock still work if they're under `/user/`.
3. **Two layers of defense.** DuckDB's lockdown stops requests before they start, and CSP `connect-src 'self'` stops anything that gets past it. Keep both.
4. **The network test must watch the browser, not just the page.** CSP violations and requests inside the DuckDB worker are invisible to `document` listeners and to the page's Resource Timing. Record at browser-context level, as `check.mjs` does with `context.on('request')`. The check must fail the run if:
   - any request carries a body;
   - any cross-origin request is made, other than a deliberate probe;
   - a deliberate probe isn't blocked by CSP.

   Compare whole origins (`new URL(u).origin`), never string prefixes: `https://site.example.evil.test` starts with `https://site.example`. `netcheck.mjs` and its tests (`npm test`) are the starting point for the foundation's Playwright network check.
5. **Don't assume numbers.** `castBigIntToDouble` doesn't cover 128-bit integers: `sum()` over integers came back as a string. The `QueryEngine` result conversion (D-016) must handle BIGINT, HUGEINT and DECIMAL explicitly.
6. **Offline caching:** the "Make available offline" control should show two figures, the download and the disk space.
   - **Download:** about 5.2 MiB.
   - **Disk space:** expected to be about 34 MiB, because Cache Storage keeps the decoded `duckdb-eh.wasm` (32.66 MiB) plus the worker script. This figure is unverified; measure it in #2.
7. **Headers come from the Worker, not a `_headers` file**, so every path, including the pre-compressed wasm, gets the same headers from one place. In production, use content-hashed file names and `Cache-Control: immutable` for the engine files.

   **To test in #2:** `run_worker_first: true` invokes the Worker on every request. The review points out that this counts toward Workers request limits, while requests served straight from assets may not. That claim is unverified against current Cloudflare pricing. The alternative is `run_worker_first: ["/duckdb/*"]`, with a `_headers` file for the other paths. Adopt it only if the same `curl` header check passes on every path.
8. **COEP is not needed** for `eh`. Add `Cross-Origin-Embedder-Policy: require-corp` only if we ever switch to the `coi` bundle.

## Routes considered

| Route | Outcome |
|---|---|
| Raw `.wasm` on Pages or Workers Static Assets | ✗ Over the 25 MiB per-file limit (32–39 MiB) |
| **Pre-compressed `.br`/`.gz` asset served by a Worker with `Content-Encoding`** | ✓ Chosen. Same origin, no extra service, about 5 MiB per file |
| R2 behind a same-origin Worker route | Not needed. Keep it as the fallback if a compressed file ever passes 25 MiB |
| Another host | Not needed |

## Verified on Cloudflare's edge

On 2026-12-03 the owner deployed the spike to `https://dataopskit-q009-spike.<subdomain>.workers.dev` with `wrangler deploy` (wrangler 4.170.0). The upload accepted all 7 assets. The largest was `duckdb-eh.wasm.gz` at 7.29 MiB. The site was then checked from macOS with `curl` and `node check.mjs`.

- [x] **Headers on every path.** These paths all returned the same CSP, COOP, CORP, `Referrer-Policy`, `X-Content-Type-Options` and `Permissions-Policy` as the local run:
  - `/`
  - `/app.js`
  - `/style.css`
  - `/duckdb/manifest.json`
  - `/duckdb/duckdb-browser-eh.worker.js`
  - `/duckdb/duckdb-eh.wasm`
- [x] **Wasm with brotli.** The response had `Content-Type: application/wasm`, `Content-Encoding: br`, `Content-Length: 5186702` and `Vary: Accept-Encoding`. Decoded, it matches the SHA-256.
- [x] **Wasm with gzip.** The response had `Content-Encoding: gzip` and was 7,647,397 bytes. Decoded, it matches the SHA-256.
- [x] **Wasm with no compression.** With `Accept-Encoding: identity`, the edge decompressed the file and returned the raw 34,242,586 bytes. It matches the SHA-256.
- [x] **`check.mjs` passes.**
  - No check failed.
  - The browser made 7 requests, none with a body.
  - The only cross-origin request was the deliberate pre-lockdown `HEAD` to `example.com`, which failed with `csp`.
  - The engine started in 644 ms.
  - Two kinds of console error appeared: Chrome's own `favicon.ico` 404, and DuckDB logging the blocked test request.

**What a first visit downloads from the edge:** 5.18 MiB in all.

| File | Bytes |
|---|---:|
| wasm | 5,186,702 |
| DuckDB worker script | 191,690 |
| `app.js` | 53,457 |
| HTML, CSS and manifest | under 1 KB |

Cloudflare compresses the HTML, JS, CSS and JSON with brotli on its own. The Worker only has to handle the wasm.

**Caching:**
- Workers Static Assets sends `Cache-Control: public, max-age=0, must-revalidate` by default.
- The wasm keeps the Worker's `max-age=3600`.
- Production should use content-hashed file names with `immutable` (design rule 7).

## Re-running the spike

The spike code isn't in this repository. The production engine in [`packages/engines`](../../packages/engines/) replaced it, and the Playwright tests in `tests/e2e/` cover the same checks.
