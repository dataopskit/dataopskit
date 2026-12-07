# Q-013 spike: DuckDB extensions under the lockdown

Issue #6 · Follows [Q-009](Q-009-duckdb-wasm.md) · Author: Claude · 2026-12-03

> **Status:** verified **locally** in Cloudflare's own runtime (`wrangler dev`), and **on Cloudflare's edge**, from a deployed `*.workers.dev` preview on 2026-12-03. Both runs used headless Chrome 156. Every check passed in both, and no request went to another origin. See [Verified on Cloudflare's edge](#verified-on-cloudflares-edge).

## Problem

The pinned `duckdb-eh.wasm` (`@duckdb/duckdb-wasm` 1.32.0, DuckDB v1.4.3) includes only `core_functions`. The Parquet, JSON, time-zone (`icu`) and Avro readers are separate extensions. With the Q-009 lockdown applied at startup, only CSV is readable. By default, DuckDB-WASM fetches extensions from `https://extensions.duckdb.org`, which CSP `connect-src 'self'` blocks, as it should.

## Answer

| Question | Result |
|---|---|
| Can Parquet and JSON work under the lockdown? | **Yes.** Vendor the extensions, serve them from our own site, and `LOAD` them at startup, **before** the lockdown. After the lock, `read_parquet`, `parquet_metadata`, `parquet_schema` and `read_json` (array and NDJSON) all work. |
| How does DuckDB find them? | `SET custom_extension_repository = '<origin>/duckdb/ext'`. The engine then requests `{repository}/v1.4.3/wasm_eh/{name}.duckdb_extension.wasm` (template found in the engine binary: `/${REVISION}/${PLATFORM}/${NAME}.duckdb_extension`). The requests are XHRs from the DuckDB worker, to the same origin. |
| Is the signature still checked? | **Yes.** `allow_unsigned_extensions` stays `false` (the default). A copy of the `json` extension with one byte flipped is refused: *"could not be loaded because its signature is either missing or invalid"*. After the lock, user SQL can't change `allow_unsigned_extensions` or `custom_extension_repository`. |
| Can user SQL load more extensions after the lock? | **No.** `LOAD icu` fails with *"Loading external extensions is disabled through configuration"*. |
| Cost of Parquet + JSON | About **+0.60 MiB** to download (brotli) and **+0.18 s** to load (132 ms + 43 ms, local). A first visit becomes about 5.8 MiB. |
| `icu` (time zones) | Works: 1.32 MiB br, 253 ms. **Recommend deferring it** (see below). |
| `avro` | Loads: 0.11 MiB br, 34 ms. `read_avro` is registered. **Cheap enough to include once a real Avro fixture proves it**; this spike had none. |
| Fallback needed? | No. A JS Parquet reader handing Arrow to `insertArrowTable` stays as the fallback if the extension route ever breaks. |

## Sizes (pinned files)

| Extension | Raw MiB | Brotli MiB | gzip MiB | SHA-256 |
|---|---:|---:|---:|---|
| `parquet` | 2.90 | 0.48 | 0.67 | `22765c8f7dc741cda2b571a66ac7bb355295d7d69a6c37e5315b265672984f55` |
| `json` | 0.78 | 0.12 | 0.18 | `b997276c8e15cc3ebdeda340d73d15dc1c4f4755ad281280451cb0a2f79302e9` |
| `icu` | 6.20 | 1.32 | 1.89 | `c152a87bf98d792ad64ef0b7bf2df89ab06ace37f49edd00b378da6163e8b38c` |
| `avro` | 0.42 | 0.11 | 0.13 | `e22ea12d23eb7e5747118f0f1344541bacfe6aeeb664d8c05c2ec8350e4ff498` |

Source: `https://extensions.duckdb.org/v1.4.3/wasm_eh/<name>.duckdb_extension.wasm`, downloaded 2026-12-03. Every file is under the 25 MiB limit even uncompressed. They're shipped pre-compressed through the Q-009 Worker route anyway, which serves any `*.wasm` path.

**Licenses:**
- `parquet`, `json` and `icu` are built from [duckdb/duckdb](https://github.com/duckdb/duckdb/blob/main/LICENSE) (MIT).
- `avro` is built from [duckdb/duckdb-avro](https://github.com/duckdb/duckdb-avro/blob/main/LICENSE) (MIT).
- `icu` also embeds the ICU library, under the [Unicode license](https://github.com/unicode-org/icu/blob/main/LICENSE). GitHub doesn't classify that license, so **verify its notice requirements before shipping `icu`.**

## Verified locally

`node check.mjs` (headless Chrome 156 via `playwright-core`) against `wrangler dev`. Three engines, each in its own worker:

| Check | Result |
|---|---|
| **Engine A**, the proposed production setup: `LOAD parquet`, `LOAD json` from this site, then the lockdown | PASS (132 ms, 43 ms) |
| `allow_unsigned_extensions` is `false` | PASS |
| `read_parquet` with zstd, snappy and gzip files (5,000 rows each), after the lock | PASS |
| `parquet_metadata`: 3 row groups, compression reported | PASS |
| `parquet_schema` shows struct, list, DECIMAL and BIGINT columns | PASS |
| DECIMAL exact via `CAST(amt AS VARCHAR)` = `3.75` | PASS |
| `read_json`: array with nested values; NDJSON with inconsistent keys | PASS |
| `LOAD icu` after the lock | PASS: blocked |
| `SET custom_extension_repository` / `SET allow_unsigned_extensions = true` after the lock | PASS: blocked |
| Parquet outside `/user/` | PASS: blocked |
| `COPY TO` outside `/user/`, and to an `https://` URL | PASS: blocked |
| `COPY TO '/user/out.parquet'` after the lock | **Allowed**, to the engine's in-memory file system (see design rule 4) |
| **Engine B**: `LOAD icu`, `LOAD avro`, lock; `AT TIME ZONE 'America/New_York'` across the 2026-03-08 DST change | PASS (07:00 UTC = 03:00 EDT) |
| **Engine C**: `LOAD json` from a repository holding a corrupted copy | PASS: refused, signature invalid |

**Headers:** the extension files get the same headers as every other path. With `Accept-Encoding: br`, `parquet.duckdb_extension.wasm` is served with `Content-Type: application/wasm` and `Content-Encoding: br` (498,915 bytes). Decoded, it matches the pinned SHA-256.

**Network:** 15 requests, all same-origin, none with a body. The only console error is Chrome's own `favicon.ico` 404.

```text
GET  document    /
GET  stylesheet  /style.css
GET  script      /app.js
GET  fetch       /duckdb/manifest.json
GET  script      /duckdb/duckdb-browser-eh.worker.js                       (engine A)
GET  fetch       /duckdb/duckdb-eh.wasm
GET  xhr         /duckdb/ext/v1.4.3/wasm_eh/parquet.duckdb_extension.wasm
GET  xhr         /duckdb/ext/v1.4.3/wasm_eh/json.duckdb_extension.wasm
GET  script      /duckdb/duckdb-browser-eh.worker.js                       (engine B)
GET  fetch       /duckdb/duckdb-eh.wasm
GET  xhr         /duckdb/ext/v1.4.3/wasm_eh/icu.duckdb_extension.wasm
GET  xhr         /duckdb/ext/v1.4.3/wasm_eh/avro.duckdb_extension.wasm
GET  script      /duckdb/duckdb-browser-eh.worker.js                       (engine C)
GET  fetch       /duckdb/duckdb-eh.wasm
GET  xhr         /duckdb/ext-tampered/v1.4.3/wasm_eh/json.duckdb_extension.wasm
```

## What the numbers looked like in JavaScript

These confirm and extend Q-009 design rule 5:
- **DECIMAL arrives unscaled.** A `DECIMAL(10,2)` value of 3.75 reaches JavaScript as an Arrow decimal object whose JSON form is `"375"`.
- **`castBigIntToDouble` silently rounds.** A BIGINT of 9,007,199,254,740,993 (2^53 + 1) reached JavaScript as the number 9,007,199,254,740,992. No error was raised. For ID columns, this is wrong data.

## Design rules for the foundation and Data Studio lite

1. **Engine startup order:**
   ```sql
   SET autoinstall_known_extensions = false;
   SET autoload_known_extensions = false;
   SET custom_extension_repository = '<origin>/duckdb/ext';
   LOAD parquet;
   LOAD json;
   SET allowed_directories = ['/user/'];
   SET enable_external_access = false;
   SET lock_configuration = true;
   ```
   Register user files only after this, under `/user/`.
2. **Pin and vendor at build time.**
   - List each extension with its SHA-256 (as `extensions.json` does).
   - Download it once from `extensions.duckdb.org`, fail on a mismatch, and serve it from our own site.
   - Never leave `allow_unsigned_extensions` on. DuckDB's signature check is the second lock on the file.
   - **In CI**, cache `vendor/` keyed on the hash of `extensions.json` (or mirror the files), so a build doesn't depend on `extensions.duckdb.org` being up. The hash check still runs on every build.
   - **Production ships only the verified extensions.** The spike's `ext-tampered/` copy exists to prove the signature check, and must never reach a real build.
3. **Extensions are tied to the DuckDB version.** Upgrading `@duckdb/duckdb-wasm` means re-pinning every extension for the new revision. Keep the path layout `{revision}/{platform}/{name}.duckdb_extension.wasm`.
4. **The lockdown limits paths, not writes.** `COPY TO` under `/user/` still works, in memory. That's useful for format conversion (DAT-04), but:
   - Register user files only from read-only sources (`registerFileBuffer`, `BROWSER_FILEREADER`).
   - **Never register writable File System Access handles**, which could let SQL write to the user's disk.
   - Anything written leaves the browser only through an explicit download the page offers.
5. **Don't use `castBigIntToDouble` for displayed values.**
   - Read BIGINT and HUGEINT as `bigint`.
   - Apply the Arrow field's scale to DECIMAL, or `CAST(... AS VARCHAR)` in SQL.
   - Show exact text for values that can't be represented. This updates Q-009 rule 5, and the `QueryEngine` conversion (D-016) owns it.
6. **`icu`: defer.**
   - Data Studio lite doesn't need time-zone arithmetic in SQL, and ORC tools use `Intl` in JavaScript.
   - It's the largest extension (1.32 MiB br, about 250 ms), and its license notice needs checking.
   - Extensions can't be loaded after the lock, so adding `icu` later means loading it at startup, or using a second engine instance.
   - Reading TIMESTAMPTZ columns from Parquet does **not** need `icu`. In #9's PyArrow fixture, `instant` casts to `2024-02-29 12:30:00+00` with only `parquet` and `json` loaded.
7. **`avro`:** cheap (0.11 MiB br). Include it at startup only once an Avro fixture written by another tool passes. Until then, DAT-03 v1 stays Parquet/CSV/JSON, as #7 assumes.
8. **Set any engine limits before the lock.**
   - A single query can use the engine's whole memory (about 3.1 GiB here). Found while reviewing #9: a cross join of two 10⁹-row ranges hit `Out of Memory` after 0.5 s.
   - `lock_configuration` also freezes `memory_limit` and `threads`, so set those between the `LOAD`s and the lock.

## Limits of this spike

- The spike's own Parquet test files were written by DuckDB itself, before the lock. **Files from another writer were checked separately:**
  - #9's three fixtures were written by PyArrow 26.0.1 (snappy, zstd, gzip; one-row row groups; list, struct, DECIMAL, DATE and TIMESTAMP with and without a time zone; BIGINT above 2^53).
  - Under the full lockdown they read with exactly the expected schema, row groups, codecs, `created_by` and key/value metadata.
- Tested in Chrome only.
- Load times vary. A cold edge visit took about 2.1 s to a ready engine; the local run took about 1.0 s.

## Verified on Cloudflare's edge

On 2026-12-03 the owner deployed the spike to `https://dataopskit-q013-spike.<subdomain>.workers.dev` with `npm run deploy`. The site was then checked with `curl` and `node check.mjs`.

- [x] **Headers:** `/`, `/app.js`, `/duckdb/duckdb-eh.wasm` and both extension files return the CSP, CORP and `nosniff` headers, with `Content-Encoding: br`.
- [x] **Hashes:** `parquet.duckdb_extension.wasm` (498,915 bytes br) and `json.duckdb_extension.wasm` (125,634 bytes br) decode to their pinned SHA-256.
- [x] **`check.mjs`:**
  - Every check passed, the same as locally.
  - The browser made 15 requests, all same-origin, none with a body, and none failed.
  - The only console error is Chrome's own `favicon.ico` 404.
- [x] **Cold-visit timings:** engine start 1,629 ms, `LOAD parquet` 268 ms, `LOAD json` 220 ms, so about 2.1 s to a ready, locked engine. The second engine started in 466 ms from cache; `icu` took 487 ms and `avro` 127 ms.

## Re-running the spike

The spike code isn't in this repository. The production engine in [`packages/engines`](../../packages/engines/) replaced it, and the Playwright tests in `tests/e2e/` cover the same checks.
