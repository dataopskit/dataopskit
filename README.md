# DataOpsKit

Browser tools for data and platform engineers. Query local files, compare datasets and debug schedules without uploading your data.

**[Open DataOpsKit](https://dataopskit.com/)** · [Try SQL Studio with sample data](https://dataopskit.com/tools/sql-studio/#sample) · [Contributing](CONTRIBUTING.md)

[![CI](https://github.com/dataopskit/dataopskit/actions/workflows/ci.yml/badge.svg)](https://github.com/dataopskit/dataopskit/actions/workflows/ci.yml) · [MIT license](LICENSE) · No login · No uploads · Works offline after setup

[![Snowflake sample report showing 428.5 idle credits and a daily breakdown by coverage](apps/site/public/screens/snowflake-idle-credits-light.webp)](https://dataopskit.com/tools/snowflake-warehouse-idle-credits/)

## Your data stays on your machine

Tool pages load only the site's own files. A strict Content Security Policy blocks requests to other origins, and automated tests check that no request carries anything you typed or opened. You can check this yourself: open DevTools → Network and use a tool. You'll see the site's own files and nothing else. Once a page is saved for offline use, it works with Wi-Fi off. [SECURITY.md](SECURITY.md) describes the full privacy model.

## Tools

**Data Studio lite.** Open a local CSV, Parquet or JSON file once, then preview, profile, model, query and test it in the same tab, with DuckDB-WASM running in your browser.

| ID | Tool | Status |
|---|---|---|
| DAT-03 | [Parquet, CSV and JSON viewer](https://dataopskit.com/tools/parquet-csv-json-viewer/) | beta |
| DAT-01 | [Column profiler](https://dataopskit.com/tools/column-profiler/) | beta |
| SQL-07 | [Schema → DDL](https://dataopskit.com/tools/schema-to-ddl/) (Snowflake, Databricks Delta, Teradata, PostgreSQL) | beta |
| SQL-04 | [SQL Studio](https://dataopskit.com/tools/sql-studio/): one read-only query at a time on your file | beta |
| DAT-12 | [Data quality rule generator](https://dataopskit.com/tools/data-quality-rule-generator/) (dbt tests, SodaCL, Great Expectations) | beta |

**Data diff.** Compare two local files by key: schema changes, added, removed and changed rows, with NULL rules and numeric tolerance. Same DuckDB-WASM engine and import checks as Data Studio.

| ID | Tool | Status |
|---|---|---|
| DAT-07 | [Data diff and reconciliation](https://dataopskit.com/tools/data-diff/) (CSV, Parquet, JSON) | beta |

**Join checker.** Before you join two local files: the cardinality, the exact row count of each join type (never by running the join), unmatched and NULL keys, the keys that fan out, and key hygiene.

| ID | Tool | Status |
|---|---|---|
| DAT-18 | [Join checker](https://dataopskit.com/tools/join-checker/) (CSV, Parquet, JSON) | beta |

**File load doctor.** Find out why a CSV file won't load: encoding, delimiter, quoting, ragged records and mojibake. Repair only what you choose, and download clean UTF-8.

| ID | Tool | Status |
|---|---|---|
| DAT-19 | [CSV file load doctor](https://dataopskit.com/tools/csv-file-load-doctor/) (UTF-8, UTF-16, Windows-1252; ragged records; mojibake) | beta |

**Analyzers and utilities.**

| ID | Tool | Status |
|---|---|---|
| SNF-01 | [Snowflake warehouse idle-credit report](https://dataopskit.com/tools/snowflake-warehouse-idle-credits/) (bring your own `WAREHOUSE_METERING_HISTORY` export) | beta |
| ORC-01 | [Scheduler-aware cron lab](https://dataopskit.com/tools/scheduler-cron-lab/) (Unix, Quartz, Airflow, Snowflake Tasks) | beta |
| ORC-02 | [Airflow `logical_date` and data-interval explainer](https://dataopskit.com/tools/airflow-logical-date-explainer/) | beta |
| ORC-03 | [UTC and timezone converter](https://dataopskit.com/tools/utc-timezone-converter/) | stable |
| ORC-04 | [Unix epoch converter](https://dataopskit.com/tools/unix-epoch-converter/) | stable |
| NET-01 | [IPv4 CIDR calculator](https://dataopskit.com/tools/ipv4-cidr-calculator/) | stable |
| NET-02 | [IPv4 address classifier](https://dataopskit.com/tools/ipv4-address-classifier/) | stable |
| NET-03 | [CIDR overlap and VPC subnet planner](https://dataopskit.com/tools/cidr-overlap-subnet-planner/) (IPv4 and IPv6) | beta |
| IDN-01 | [JWT inspector](https://dataopskit.com/tools/jwt-inspector/) (decode and expiry check; no signature verification) | stable |
| DAT-02 | [JSON formatter and validator](https://dataopskit.com/tools/json-formatter/) | stable |
| OBS-03 | [SLO and error budget calculator](https://dataopskit.com/tools/slo-error-budget-calculator/) | stable |
| SWE-01 | [Base64 and URL encoder/decoder](https://dataopskit.com/tools/base64-url-encoder/) | stable |
| SQL-12 | [Date format string translator](https://dataopskit.com/tools/date-format-translator/) (Snowflake, Spark, Java, Python, BigQuery, PostgreSQL) | beta |
| ORC-11 | [dbt artifact analyzer](https://dataopskit.com/tools/dbt-artifact-analyzer/) (failures, timing, coverage, lineage) | beta |
| DBX-07 | [Delta Lake transaction log explorer](https://dataopskit.com/tools/delta-log-explorer/) (commit history, schema changes, small files) | beta |
| SQL-13 | [Warehouse data type mapper](https://dataopskit.com/tools/data-type-mapper/) (Snowflake, Databricks, BigQuery, PostgreSQL, Teradata, DuckDB) | beta |
| SWE-04 | [Hash and UUID workbench](https://dataopskit.com/tools/hash-uuid-workbench/) (SHA-1/256/384/512, UUID v4/v7, ULID) | beta |

Open work is in the [issues](https://github.com/dataopskit/dataopskit/issues).

## Run it locally

You need Node.js 22 or later. Build the site and start its local Cloudflare Worker preview. No Cloudflare account is needed.

```bash
npm ci
npm run build
npm --workspace @dataopskit/site run preview
```

Then open http://127.0.0.1:8787. For hot reload and the test commands, see [CONTRIBUTING.md](CONTRIBUTING.md#development-setup).

## Browser support

Current Chrome, Edge and Firefox, and Safari 16.4 or later. Data Studio and offline mode also need WebAssembly and service workers, which all of these have.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md). Report security problems privately, as [SECURITY.md](SECURITY.md) describes.

## License

[MIT](LICENSE)
