# @dataopskit/engines

The browser `QueryEngine` (D-016) powers Data Studio, Data diff, Join checker, Duplicate finder and the SCD Type 2 debugger. It runs DuckDB-WASM 1.32.0 (`eh` bundle, DuckDB v1.4.3) in a Web Worker, with DuckDB's `parquet` and `json` extensions served from our own site (D-024, D-025). Every engine and extension file is hash-pinned: the build checks its SHA-256 against `duckdb.pins.json`. The extensions also carry DuckDB's own signature, which DuckDB checks on `LOAD` because `allow_unsigned_extensions` stays `false`.

```ts
import { DuckDBEngine, EngineError } from '@dataopskit/engines';

const engine = new DuckDBEngine();          // files load from this page's origin
await engine.ready();                       // keep engine actions disabled until this resolves
const file = await engine.registerFile(picked.name, picked);   // → { path: '/user/f1.csv', … }
const result = await engine.query(`SELECT * FROM read_csv('${file.path}', delim = ',')`, {
  maxRows: 100,
  timeoutMs: 10_000,
  signal: ctx.signal,
});
```

## What it guarantees

- **Startup order** (issue #15): `custom_extension_repository` → `LOAD parquet`, `LOAD json` → `memory_limit` → autoinstall and autoload off → `allowed_directories = ['/user/']` → `enable_external_access = false` → `lock_configuration = true`. The settings are then read back, and the engine is offered only if every one matches. See `src/duckdb/lockdown.ts`.
- **Files** get a generated path under `/user/` (`/user/f1.csv`). The user's file name never reaches a path or SQL; only a lowercase extension is kept, so DuckDB can detect the format. Only `File`, `Blob` and `Uint8Array` are accepted: a `File` is read through `BROWSER_FILEREADER`, read-only (Q-013 rule 4).
- **Exact values**: BIGINT, UBIGINT, HUGEINT, UHUGEINT and DECIMAL come back as decimal strings (`"9007199254740993"`, `"12.50"`). `castBigIntToDouble` stays off and `arrowLosslessConversion` stays on, so TIMETZ keeps its offset (`"12:30:00+05:30"`), BIT stays a bit string (`"101"`), TIMESTAMP is ISO 8601 with up to microseconds (`"2024-02-29T12:30:00"`), and TIMESTAMPTZ ends in `Z`. See `src/duckdb/arrow.ts` for every type.
- **Decimals as text** (`@dataopskit/engines/decimal-text`): DuckDB writes a DECIMAL(p,p), whose values all lie between -1 and 1, without the zero before the point (`.25`, `-.05`, `.00`), in `CAST(… AS VARCHAR)` and in CSV. CSV and TSV exports write `0.25` instead: each such column, also inside a LIST, STRUCT, MAP or UNION, is cast to DECIMAL(p+1,p) first, which holds every value exactly. Tools that compare or show values as text use `textSql(expr, type)` for the same text. Neither goes through DOUBLE.
- **Cancel and time limit** are enforced from outside the worker. The busy worker is terminated, and a new one boots and locks down. Only then are the registered files registered again, at the same paths. Errors are always `EngineError` with a `code`: `CANCELLED`, `TIMEOUT`, `QUERY_FAILED`, `ENGINE_FAILED`, `ENGINE_CLOSED` or `INVALID_ARGUMENT`.
- **A failed download is reported at once** (#129). DuckDB's own worker never reports one. `src/duckdb/boot.worker.ts` watches the WASM load, then runs the pinned worker script, which stays unedited. The engine rejects with `ENGINE_FAILED`, and the next call tries again.

## Tests in Node

`@dataopskit/engines/node` exports `NodeDuckDBEngine`, a `QueryEngine` for Vitest. It runs the same pinned DuckDB through its Node build, with the same startup statements, the same lock check and the same Arrow conversion. DuckDB downloads its `parquet` and `json` extensions through `XMLHttpRequest`; while the lockdown runs, an in-memory stand-in answers only the pinned extension URLs, with bytes checked against their SHA-256 pins (from `vendor/`, downloaded on first use). Tools use it to test their real SQL against the fixtures.

It is test only. The Node build is blocking, so a running query can't be cancelled or timed out there; `restart()` stands in for the browser engine's restart after a cancel (files come back at the same paths, tables and views are gone).

## Build

`scripts/duckdb-assets.mjs` runs in the site build (`apps/site` `npm run build`).
- It checks every pinned file in `duckdb.pins.json` against its SHA-256 and fails the build on a mismatch.
- It writes `dist/duckdb/`: the worker script, plus `.br` and `.gz` copies of the `.wasm` and of each extension.
- Extensions are downloaded once into `vendor/`, which is git-ignored and cached by CI keyed on the pin file.
- The output must be exactly the pinned set; anything else fails the build.

To upgrade DuckDB-WASM, re-pin every entry in `duckdb.pins.json`. The extensions are tied to the DuckDB revision (Q-013 rule 3).

## Limits

- **DECIMAL(38,38) inside a LIST, STRUCT, MAP or UNION** keeps DuckDB's text, `.5`, in CSV and in text comparisons: it has no wider DECIMAL to cast to. A top-level DECIMAL(38,38) is written `0.5`.
- **Writes:** `COPY … TO '/user/…'` still writes, to the engine's in-memory file system. SQL-04 must refuse statements other than one read-only query itself, before calling `query()`.
- **Dev server:** `astro dev` does not serve the engine files. Use `npm run build` and `npm --workspace @dataopskit/site run preview`.
- **Browsers:** every pull request tests the engine in Chrome. The DAT-03 and SQL-04 `@smoke` journeys also run it in Firefox and WebKit in the nightly CI run (AGENTS.md, workflow rule 9).
