# ORC-11 spec: dbt artifact analyzer

Issue #112.

## Inputs

- `manifest.json` (up to 64 MiB, 50,000 resources) and optional `run_results.json` (up to 32 MiB, 100,000 results), as JSON text. Either alone works; without a manifest, results are listed by ID and coverage and lineage are off.
- The kind and version come from `metadata.dbt_schema_version`, e.g. `https://schemas.getdbt.com/dbt/manifest/v12.json`.
- Supported: manifest v12 and run_results v6 (dbt 1.8 to 2.0, per the dbt docs). Manifest v7–v11 and run_results v4–v5 are read with `OLDER_SCHEMA`; newer ones with `NEWER_SCHEMA`; older ones fail with `UNSUPPORTED_SCHEMA`. Malformed JSON, a non-dbt file and the wrong artifact fail with `MALFORMED_JSON`, `NOT_DBT_ARTIFACT` and `WRONG_ARTIFACT`.
- SQL and Jinja are never executed: only declared fields are read.

## Analyses

- **Failures:** results with status error, runtime error, fail, warn, partial success or skipped, worst first, with message (capped at 2,000 characters), failing rows, the tested resource and column, and for a skip the nearest upstream error.
- **Timing:** wall clock, summed execution time, threads, per-type totals, model median and 90th percentile, the 25 slowest models/seeds/snapshots with compile and execute time, the slowest tests, and the critical path (longest chain by execution time through models, seeds and snapshots).
- **Coverage:** root-project models with no generic, singular or unit test; models and columns without descriptions; tests per column, including columns only a test names.
- **Data dictionary (#14):** one row per root-project model column, as CSV or Markdown: `model`, `column`, `type`, `description`, `tests`, `tags`. `type` is the column's `data_type` in the manifest, which is only what the project declares ([dbt: data_type](https://docs.getdbt.com/reference/resource-properties/data-types)); warehouse types are in `catalog.json` ([dbt: catalog.json](https://docs.getdbt.com/reference/artifacts/catalog-json)), which this tool doesn't read, so an undeclared type is blank. `tests` are the generic test names (`test_metadata.name`) or a singular test's own name, sorted, without repeats; `tags` are the column's tags. A model with no columns gets one row with only its name. The manifest has no data, so there are no null or distinct counts (that's DAT-01).
- **Lineage:** from `depends_on.nodes`, tests left out. Up to 10 levels and 500 rows per tree; each resource is expanded once at its shortest distance, repeats and cycles are marked. A cycle in the manifest is reported as `CYCLE`.

## Unverified

- The status list beyond `success` and `pass` (error, fail, warn, skipped, runtime error, no-op, partial success) is from dbt's source code, not its docs.
- The manifest version for dbt Fusion is not documented.

## Sources

- [dbt artifacts overview](https://docs.getdbt.com/reference/artifacts/dbt-artifacts)
- [manifest.json](https://docs.getdbt.com/reference/artifacts/manifest-json): the dbt version → manifest version table
- [run_results.json](https://docs.getdbt.com/reference/artifacts/run-results-json): current schema v6
