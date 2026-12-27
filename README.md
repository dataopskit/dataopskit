# DataOpsKit

Browser tools for data analysts, data engineers and platform engineers. Query local files, compare datasets and debug schedules without uploading your data.

**[Open DataOpsKit](https://dataopskit.com/)** · [Try SQL Studio with sample data](https://dataopskit.com/tools/sql-studio/#sample) · [Contributing](CONTRIBUTING.md)

[![CI](https://github.com/dataopskit/dataopskit/actions/workflows/ci.yml/badge.svg)](https://github.com/dataopskit/dataopskit/actions/workflows/ci.yml) · [MIT license](LICENSE) · No login · No uploads · Works offline after setup

[![DataOpsKit homepage with a sample query, search and the tool catalog](docs/images/homepage.webp)](https://dataopskit.com/)

## Try it in 30 seconds

1. [Open SQL Studio with sample data](https://dataopskit.com/tools/sql-studio/#sample). The sample loads a file and fills the editor.
2. Review the query and click **Run**. Opening the link alone never runs the SQL.
3. Choose **Chart** to plot the result or **Profile** to inspect the source columns.

[![SQL Studio typing a query on a file, running it and charting the result, then Data Diff, Join Checker and a wall of all the tools](docs/images/demo.gif)](https://dataopskit.com/tools/sql-studio/#sample)

With your own data, you can query up to four CSV, Parquet or JSON files together (256 MiB total), draft data quality checks or [check a join for duplicate keys](https://dataopskit.com/tools/join-checker/).

## Privacy and offline use

Processing happens in your browser. A strict [Content Security Policy](apps/site/worker/security-headers.js) restricts connections to the site’s own origin, and [automated tests](tests/e2e/foundation.spec.ts) check that requests carry no tool input. Open **DevTools → Network** while running a sample to see which site assets load. The [privacy model](SECURITY.md#privacy-model) explains local transfers, shared links and what the browser remembers.

To work offline, choose **Offline → Make available offline**, wait for **Ready**, then disconnect and reload. The offline copy contains the app. Bring your own files when you reopen it.

## Tools

<details>
<summary>Browse all tools and their release status</summary>

| ID | Tool | Status |
|---|---|---|
| DAT-03 | [Parquet, CSV and JSON viewer](https://dataopskit.com/tools/parquet-csv-json-viewer/) | stable |
| DAT-05 | [JSON flattener](https://dataopskit.com/tools/json-flattener/) | stable |
| DAT-04 | [CSV, JSON and Parquet converter](https://dataopskit.com/tools/csv-json-parquet-converter/), with CSV delimiter and Parquet compression options | stable |
| CLD-03 | [AWS ARN Builder and Parser](https://dataopskit.com/tools/aws-arn-builder/) | stable |
| DAT-01 | [Column profiler](https://dataopskit.com/tools/column-profiler/) | stable |
| SQL-07 | [Schema → DDL](https://dataopskit.com/tools/schema-to-ddl/) (Snowflake, Databricks Delta, Teradata, PostgreSQL) | stable |
| SQL-04 | [SQL Studio](https://dataopskit.com/tools/sql-studio/): one read-only query at a time on up to four files | stable |
| DAT-12 | [Data quality rule generator](https://dataopskit.com/tools/data-quality-rule-generator/) (dbt tests, SodaCL, Great Expectations) | stable |
| DAT-07 | [Data diff and reconciliation](https://dataopskit.com/tools/data-diff/) (CSV, Parquet, JSON) | stable |
| DAT-23 | [File Manifest Checker](https://dataopskit.com/tools/file-manifest-checker/) | beta |
| DAT-24 | [SCD Type 2 Debugger](https://dataopskit.com/tools/scd-type-2-debugger/) | stable |
| DAT-18 | [Join checker](https://dataopskit.com/tools/join-checker/) (CSV, Parquet, JSON) | stable |
| DAT-19 | [CSV file load doctor](https://dataopskit.com/tools/csv-file-load-doctor/) (UTF-8, UTF-16, Windows-1252; ragged records; mojibake) | stable |
| DAT-20 | [Paste to Table](https://dataopskit.com/tools/paste-to-table/) | beta |
| DAT-21 | [Compare two lists](https://dataopskit.com/tools/compare-two-lists/) (only in A/B, duplicates, near-matches, SQL IN / VALUES) | stable |
| DAT-22 | [Duplicate finder](https://dataopskit.com/tools/duplicate-finder/) (CSV, Parquet, JSON; conflicting columns, near-matches, deduplicated export) | stable |
| SNF-01 | [Snowflake warehouse idle-credit report](https://dataopskit.com/tools/snowflake-warehouse-idle-credits/) (bring your own `WAREHOUSE_METERING_HISTORY` export) | beta |
| ORC-01 | [Scheduler-aware cron lab](https://dataopskit.com/tools/scheduler-cron-lab/) (Unix, Quartz, Airflow, Snowflake Tasks) | stable |
| ORC-02 | [Airflow `logical_date` and data-interval explainer](https://dataopskit.com/tools/airflow-logical-date-explainer/) | stable |
| ORC-03 | [UTC and timezone converter](https://dataopskit.com/tools/utc-timezone-converter/) | stable |
| ORC-04 | [Unix epoch converter](https://dataopskit.com/tools/unix-epoch-converter/) | stable |
| NET-01 | [IPv4 CIDR calculator](https://dataopskit.com/tools/ipv4-cidr-calculator/) | stable |
| NET-02 | [IPv4 address classifier](https://dataopskit.com/tools/ipv4-address-classifier/) | stable |
| NET-03 | [CIDR overlap and VPC subnet planner](https://dataopskit.com/tools/cidr-overlap-subnet-planner/) (IPv4 and IPv6) | stable |
| IDN-01 | [JWT inspector](https://dataopskit.com/tools/jwt-inspector/) (decode and expiry check; no signature verification) | stable |
| DAT-02 | [JSON formatter and validator](https://dataopskit.com/tools/json-formatter/) | stable |
| OBS-03 | [SLO and error budget calculator](https://dataopskit.com/tools/slo-error-budget-calculator/) | stable |
| SWE-01 | [Base64 and URL encoder/decoder](https://dataopskit.com/tools/base64-url-encoder/) | stable |
| SQL-12 | [Date format string translator](https://dataopskit.com/tools/date-format-translator/) (Snowflake, Spark, Java, Python, BigQuery, PostgreSQL) | stable |
| ORC-11 | [dbt artifact analyzer](https://dataopskit.com/tools/dbt-artifact-analyzer/) (failures, timing, coverage, lineage, manifest comparison) | beta |
| DBX-07 | [Delta Lake transaction log explorer](https://dataopskit.com/tools/delta-log-explorer/) (commit history, schema changes, small files) | beta |
| SQL-13 | [Warehouse data type mapper](https://dataopskit.com/tools/data-type-mapper/) (Snowflake, Databricks, BigQuery, PostgreSQL, Teradata, DuckDB) | stable |
| ORC-14 | [Incremental load and cursor simulator](https://dataopskit.com/tools/incremental-load-simulator/) (ties, late rows, lookback) | stable |
| SWE-04 | [Hash and UUID workbench](https://dataopskit.com/tools/hash-uuid-workbench/) (SHA-1/256/384/512, UUID v4/v7, ULID) | stable |
| SQL-24 | [dim_date and fiscal calendar generator](https://dataopskit.com/tools/dim-date-fiscal-calendar/) (4-5-4, 4-4-5, 5-4-4, calendar fiscal; CSV and SQL for 5 dialects) | stable |
| SWE-08 | [API response and pagination inspector](https://dataopskit.com/tools/api-response-inspector/) (REST and GraphQL pages; repeated pages, cursor loops, duplicate IDs) | stable |
| SWE-03 | [Text, JSON and YAML Diff](https://dataopskit.com/tools/text-json-yaml-diff/) | beta |
| SWE-07 | [YAML, JSON and TOML converter](https://dataopskit.com/tools/yaml-json-toml-converter/) (YAML 1.2 Core Schema, exact large integers, lossy-conversion warnings) | beta |

</details>

Open work is in the [issues](https://github.com/dataopskit/dataopskit/issues).

## Run it locally

We recommend Node.js 24 with npm to match CI. The minimum is 22.23.4. The first build downloads pinned DuckDB extensions. You can run the local Cloudflare Worker preview without an account.

```bash
git clone https://github.com/dataopskit/dataopskit.git
cd dataopskit
npm ci
npm run build
npm --workspace @dataopskit/site run preview
```

Then open http://127.0.0.1:8787. For hot reload and the test commands, see [CONTRIBUTING.md](CONTRIBUTING.md#development-setup).

## Browser support

Current Chrome, Edge and Firefox, and Safari 16.4 or later. The file tools and offline mode also need WebAssembly and service workers, which all of these have.

## Contributing

Start with the [contributor guide](CONTRIBUTING.md), [architecture overview](docs/architecture.md) and [code of conduct](CODE_OF_CONDUCT.md). Report security problems privately, as [SECURITY.md](SECURITY.md) describes.

## License

[MIT](LICENSE)
