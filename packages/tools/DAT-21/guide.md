## How to use

1. Paste **List A** and **List B**, one value per line (such as two spreadsheet columns or ID exports).
2. Read the summary counts: **Only in A**, **Only in B**, **In both**, **Repeated in A / B**, and **Near matches** (values that differ only by case or surrounding spaces).
3. Switch between groups to inspect, copy or download any subset, or turn on **Ignore case** / **Trim surrounding spaces** to re-match.
4. Pick a group, database and format (`IN (...)` or `VALUES`) in **SQL IN / VALUES list** and copy the escaped SQL directly.

## Worked examples

- **Leading zeros (`007` vs `7`):** In the sample, List A has `007` and `014`, while List B has `007` and `7`. Exact comparison keeps `007` in **In both** and flags `7` as **Only in B**. In **Auto** SQL mode, the leading zero keeps all values quoted as text so `007` does not silently turn into `7`.
- **Case and whitespace near-matches:** `Alice` vs `alice` and `bob ` vs `bob` appear in **Only in A** / **Only in B** by default and are surfaced in **Near matches** with trailing spaces shown as `·`.
- **SQL quoting across databases:** `O'Brien` becomes `'O''Brien'` in PostgreSQL, DuckDB and Snowflake, and `'O\'Brien'` in Databricks SQL and BigQuery. `C:\exports\q4` keeps literal backslashes in PostgreSQL and DuckDB, and doubles them (`\\`) in Snowflake, Databricks SQL and BigQuery.

## Common gotchas

- **String quoting differs by database:**
  - **PostgreSQL** (`standard_conforming_strings = on`, default since 9.1) and **DuckDB** double single quotes (`''`) and treat backslashes as literal characters ([PostgreSQL docs](https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-STRINGS), [DuckDB docs](https://duckdb.org/docs/stable/sql/data_types/literal_types.html#string-literals)).
  - **Snowflake** treats backslash as an escape character in single-quoted strings, so backslashes must be doubled (`\\`) and single quotes escaped (`''` or `\'`) ([Snowflake docs](https://docs.snowflake.com/en/sql-reference/data-types-text#single-quoted-string-constants)).
  - **Databricks SQL** and **BigQuery** treat backslash as an escape character and require `\'` for single quotes (`''` is not a quote escape inside `'...'`) ([Databricks docs](https://docs.databricks.com/en/sql/language-manual/data-types/string-type.html), [BigQuery docs](https://cloud.google.com/bigquery/docs/reference/standard-sql/lexical#string_and_bytes_literals)).
- **`NULL` inside `NOT IN (...)` returns zero rows:** In SQL three-valued logic, `x NOT IN ('a', NULL)` is false for a matching value and unknown otherwise, so a WHERE clause matches nothing. By default, blank lines and literal `NULL` values are skipped and counted.
- **Long `IN` lists:**
  - **Snowflake** documents a hard limit of **200,000** expressions in an `IN` list ([Snowflake IN docs](https://docs.snowflake.com/en/sql-reference/constructs/where)). Above that, load values into a temporary table or `VALUES` join.
  - **BigQuery** has no fixed `IN` element count but limits unresolved SQL queries to **1 MB** ([BigQuery quotas](https://cloud.google.com/bigquery/quotas#query_jobs)). BigQuery also has no standalone `VALUES (...)` table clause in `FROM`, so this tool emits `SELECT v FROM UNNEST([...]) AS v` instead.
  - **PostgreSQL**, **Databricks SQL** and **DuckDB** do not document a fixed `IN` element cap (unverified exact planner thresholds); this tool warns above 10,000 items and suggests a temporary table or `VALUES` join.
- **Multi-column pastes:** If you paste tab-separated spreadsheet columns or multi-column CSV rows, the tool warns rather than guessing which column you meant.
- **Keeping duplicates for "In both":** Unticking **Remove duplicates** keeps repeated rows in the SQL output. For **In both**, each shared value is kept as many times as it is paired across both lists (`min(count in A, count in B)`, matching SQL `INTERSECT ALL`), in List A's order and spelling — so a value that appears once in each list is written once, not twice.

## FAQ

**When should I use Compare Two Lists instead of Data Diff?**
Use Compare Two Lists for a fast paste of IDs, emails or table names with no file upload or query engine startup. Use [Data diff](/tools/data-diff/) when you have two CSV, Parquet or JSON files and want row-by-row column changes by key.

**Are my lists sent anywhere or stored in URLs?**
No. Everything runs locally in this tab, and this tool never creates share links.
