## How to use

1. Drop a Parquet, CSV or JSON file anywhere on this page, or click **Choose a file**. To see how it works first, click **Try a sample**. If you opened a file in another file tool, the Rules tab uses that file.
2. Read the **Suggested rules**. Each one says what in the file suggested it. Untick any rule you don't want; numeric ranges start unticked.
3. Pick a **Format**: dbt, SodaCL or Great Expectations. The model, dataset or suite name starts from the file name; change it if your table is called something else. For dbt, pick the version you run.
4. Click **Copy rules** and paste the text into your project. Review it there like any other change.

## What it suggests

- **Not null**, when no record is NULL. dbt `not_null`; SodaCL `missing_count(col) = 0`; GX `expect_column_values_to_not_be_null`.
- **Unique (candidate key)**, when there are at least 2 records, no NULL, and every value is different. dbt `unique`; SodaCL `duplicate_count(col) = 0`; GX `expect_column_values_to_be_unique`.
- **Accepted values**, for a text column with 2 to *N* distinct values (10 by default, up to 50), some repeated. dbt `accepted_values`; SodaCL `invalid_count(col) = 0` with `valid values`; GX `expect_column_values_to_be_in_set`.
- **Range (optional)**, from a number column's observed min and max. dbt `dbt_utils.accepted_range`; SodaCL `min(col) >= …` and `max(col) <= …`; GX `expect_column_values_to_be_between`.

The list under **Not suggested** says why a column got fewer rules: every value NULL, too many distinct values, numbers stored as text, an estimated profile, or a date column.

## Examples

**The sample orders.** `order_id` has six different values in six records, so it gets `not_null` and a `unique` candidate. `region` holds `AMER`, `APAC` and `EMEA`, so it gets accepted values. `amount` is `DECIMAL(6,2)`, so its range 15.00 to 2450.00 is offered but unticked. `ordered_at` is a timestamp: the note says date and time ranges are outside this release. `quantity` has a missing value, so it gets no `not_null`; its range 1 to 12 is offered but unticked.

**Odd names stay intact.** A column named `select`, `Order ID` or `yes` is quoted wherever the format needs it. In dbt YAML, `yes` becomes `"yes"` so YAML 1.1 parsers don't read it as `true`, and a name that isn't lowercase `snake_case` gets `quote: true`. In SodaCL the column is written as a double-quoted SQL identifier, `"Order ID"`. A dataset name such as `analytics.orders` is written as `checks for orders:`, with a comment to set `schema: analytics` on the Soda data source, because SodaCL takes the table name only.

**Exact numbers.** A BIGINT range such as `9007199254740993` is written with every digit, in YAML and in the Great Expectations JSON.

## Gotchas

- **Rules describe this file, not your table.** A column with no NULL today may get one tomorrow. A `unique` that holds in a sample can fail on the full table. Treat every rule as a draft.
- **Empty text is not NULL.** `not_null` and `missing_count` don't catch `""`. The rule's reason says when a column has empty text.
- **NULL is not checked by accepted values.** dbt's `accepted_values`, SodaCL's `valid values` and Great Expectations' `expect_column_values_to_be_in_set` look at non-NULL values; pair them with not null if needed.
- **Above 100,000 records** the profile estimates distinct counts, so `unique` and accepted values are not suggested. Not null and ranges are still exact.
- **Values with a single quote** get no accepted-values rule, because each tool quotes them into SQL differently.
- **dbt versions.** dbt 1.8 renamed `tests:` to `data_tests:` and still accepts both. dbt 1.10.5 added the `arguments:` property for test inputs, and Fusion requires it. Pick the version you run.
- **Ranges in dbt need dbt-utils.** `dbt_utils.accepted_range` comes from the dbt-utils package, not dbt itself.
- **Great Expectations** output is a GX Core 1.x suite: `name`, `expectations` with `type` and `kwargs`. GX 0.x used different keys (`expectation_suite_name`, `expectation_type`).

## FAQ

**Is my file uploaded?** No. Profiling and rule generation run in the local engine in this tab. Rules, column names and values are never put in the link or saved. Check DevTools → Network: only the site's own files load.

**Why SodaCL and not Soda's newer contract language?** This release writes SodaCL (Soda Core v3) checks. Soda's data contracts use a different YAML.

**Does it work offline?** Yes, once you have clicked **Make available offline** in the header and it says **Ready**.

**Related tools:** [Column Profiler](/tools/column-profiler/) shows the profile behind each rule. [Schema to DDL](/tools/schema-to-ddl/) writes the CREATE TABLE. [Parquet, CSV and JSON Viewer](/tools/parquet-csv-json-viewer/) shows the records.

## Sources

- dbt: [Add data tests to your DAG](https://docs.getdbt.com/docs/build/data-tests), [data_tests property](https://docs.getdbt.com/reference/resource-properties/data-tests), [Upgrading to v1.8](https://docs.getdbt.com/docs/dbt-versions/dbt-upgrade/upgrading-to-v1.8), [quote property](https://docs.getdbt.com/reference/resource-properties/quote), [dbt-utils accepted_range](https://github.com/dbt-labs/dbt-utils#accepted_range-source).
- SodaCL v3: `checks for`, `missing_count`, `duplicate_count`, `invalid_count` with `valid values`, and `min`/`max` thresholds, as used in [soda-core's v3 tests](https://github.com/sodadata/soda-core/tree/v3/soda/core/tests/data_source). Soda's v3 reference pages have moved; the current docs describe the [contract language](https://docs.soda.io/soda-documentation/developer-tools/contract-language-reference).
- SodaCL dataset names: the [v3 grammar](https://github.com/sodadata/soda-core/blob/v3/soda/core/soda/sodacl/antlr/SodaCLAntlr.g4) reads `checks for` then a single identifier, and [`DataSource.qualified_table_name`](https://github.com/sodadata/soda-core/blob/v3/soda/core/soda/execution/data_source.py) puts the data source's `schema` in front of it. Read in the source on 2026-12-09. Soda's v3 troubleshooting page, which reportedly said a schema in the dataset name is not supported, has moved, so that wording is unverified.
- Great Expectations: [ExpectationSuite](https://docs.greatexpectations.io/docs/reference/api/ExpectationSuite_class), and the expectation classes in [great_expectations/expectations/core](https://github.com/great-expectations/great_expectations/tree/develop/great_expectations/expectations/core).
