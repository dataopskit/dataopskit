# ORC-11 spec: dbt artifact analyzer

Issue #112.

## Inputs

- `manifest.json` (up to 64 MiB, 50,000 resources) and optional `run_results.json` (up to 32 MiB, 100,000 results), as JSON text. Either alone works; without a manifest, results are listed by ID and coverage and lineage are off.
- The kind and version come from `metadata.dbt_schema_version`, e.g. `https://schemas.getdbt.com/dbt/manifest/v12.json`.
- Supported: manifest v12 and run_results v6 (dbt 1.8 to 2.0, per the dbt docs). Manifest v7–v11 and run_results v4–v5 are read with `OLDER_SCHEMA`; newer ones with `NEWER_SCHEMA`; older ones fail with `UNSUPPORTED_SCHEMA`. Malformed JSON, a non-dbt file and the wrong artifact fail with `MALFORMED_JSON`, `NOT_DBT_ARTIFACT` and `WRONG_ARTIFACT`.
- **Files chosen together:** up to 20 are checked before any gets a slot, by the first 16 KiB, or by the whole file when that names no schema (a file reformatted with sorted keys). The first manifest and the first run results are used. Every other file is listed with its reason: `EMPTY_FILE`, `SECOND_FILE`, `NOT_USED`, `FILE_TOO_LARGE` or `FILE_ERROR`. An empty file never replaces one already open. A file chosen on its own that names no artifact goes to the input it was chosen for (a dropped one to the manifest), and the analysis says what is wrong with it.
- Statuses, resource types and IDs come from the file, so they are counted and looked up without `Object.prototype`: a status called `toString` or `__proto__` is counted like any other.
- SQL and Jinja are never executed: only declared fields are read.

## Analyses

- **Failures:** results with status error, runtime error, fail, warn, partial success or skipped, worst first, with message (capped at 2,000 characters), failing rows, the tested resource and column, and for a skip the nearest upstream error.
- **Timing:** wall clock, summed execution time, threads, per-type totals, model median and 90th percentile, the 25 slowest models/seeds/snapshots with compile and execute time, the slowest tests, and the critical path (longest chain by execution time through models, seeds and snapshots).
- **Coverage:** root-project models with no generic, singular or unit test; models and columns without descriptions; tests per column, including columns only a test names.
- **Data dictionary (#14):** one row per root-project model column, as CSV or Markdown: `model`, `column`, `type`, `description`, `tests`, `tags`. `type` is the column's `data_type` in the manifest, which is only what the project declares ([dbt: data_type](https://docs.getdbt.com/reference/resource-properties/data-types)); warehouse types are in `catalog.json` ([dbt: catalog.json](https://docs.getdbt.com/reference/artifacts/catalog-json)), which this tool doesn't read, so an undeclared type is blank. `tests` are the generic test names (`test_metadata.name`) or a singular test's own name, sorted, without repeats; `tags` are the column's tags. A model with no columns gets one row with only its name. The manifest has no data, so there are no null or distinct counts (that's DAT-01).
- **Lineage:** from `depends_on.nodes`, tests left out. Up to 10 levels and 500 rows per tree; each resource is expanded once at its shortest distance, repeats and cycles are marked. A cycle in the manifest is reported as `CYCLE`.

## Comparison (#70)

**Compare two manifests** has its own page mode, with a Baseline and a Current slot. In Compare, a file replaces only its own slot. Two manifests opened together in Analyze replace both slots in selection order, with Swap available. Automatic pairing needs exactly two files, each with a manifest `dbt_schema_version`. With more files, the first manifest is analyzed and the others are listed as not used. The two together may be 64 MiB, checked before either is read in full. The worker parses each into a compact summary before it reads the next.

- **Matching:** resources and tests by `unique_id`; columns by exact name, then ignoring case and quotes.
- **Resources:** added and removed, for everything but tests. One that the other manifest lists under `disabled` says so.
- **Columns:** added and removed, on resources in both manifests, as separate facts. Never a guessed rename.
- **Declared types:** only where both manifests declare a `data_type` and the two differ after ignoring case and spaces. `int` and `integer` count as different.
- **Tests:** added and removed. dbt puts a hash of a generic test's arguments in its ID, so a test whose arguments changed is a removal and an addition. A removed and an added test with the same name on the same column are paired one to one and marked **other arguments**. Those, and tests whose resource was removed, are not counted as lost.
- **Descriptions:** a resource or column description that was there and is now empty.
- **Dependencies:** `depends_on.nodes` added and removed.
- **Downstream:** for each resource that was removed, or lost a column, test or description, or changed a type or dependency: the models that read from it directly or through others, nearest first. Removals come first in the list, then changed columns, types and dependencies, then lost tests, then lost descriptions. A removed resource uses the baseline's graph and counts only models still in the current manifest. The count is exact, 100 names are listed, and counting stops after 50,000,000 visited resources with `DOWNSTREAM_NOT_COUNTED`.
- **Warnings:** `DIFFERENT_PROJECTS`, `BASELINE_IS_NEWER` (by `generated_at`).
- **Not compared:** SQL, configuration, test severity, macros, and warehouse types.

## Unverified

- That a generic test's ID changes with its arguments is from the IDs dbt writes, not from a documented promise.

- The status list beyond `success` and `pass` (error, fail, warn, skipped, runtime error, no-op, partial success) is from dbt's source code, not its docs.
- The manifest version for dbt Fusion is not documented.

## Sources

- [dbt artifacts overview](https://docs.getdbt.com/reference/artifacts/dbt-artifacts)
- [manifest.json](https://docs.getdbt.com/reference/artifacts/manifest-json): the dbt version → manifest version table
- [run_results.json](https://docs.getdbt.com/reference/artifacts/run-results-json): current schema v6
