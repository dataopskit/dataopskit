## How to use

Paste a query result or spreadsheet range. Check whether the first row contains column names. Choose CSV, Markdown, INSERT, an IN list or a VALUES table, then select Convert table. Ctrl+Enter or ⌘+Enter also converts.

## Worked example

The sample contains two orders with ID `007`. Choose IN list and leave Auto and Remove duplicates selected. The result is `IN ('007', '008')`. To use names instead, select the second column and convert again. A single quote in O'Brien is escaped for the selected dialect.

Open table in SQL Studio passes a read-only DuckDB query containing all rows to the current tab. Review the query before selecting Run. The query uses literal rows and requires no external database.

## Gotchas

- For a single column without a heading, turn off First row contains column names. Auto uses text for leading zeros. Number skips invalid values and reports them.
- A blank cell or the text NULL is omitted from SQL lists. A NULL in a NOT IN filter prevents matches. INSERT preserves cells as text, even empty strings. Check destination types and quoting before execution.
- A flush plus sign continues a psql cell when the next row leaves the other columns blank. Use TSV if every column wraps at once, or if a literal plus and blank fields make the wrap ambiguous. Copy the table without prompts, banners or footers.
- For a web page, choose HTML before pasting to prefer clipboard markup. This reader extracts cells and line breaks from one simple table. It ignores styling and does not reproduce page layout.
- [Snowflake WHERE](https://docs.snowflake.com/en/sql-reference/constructs/where) documents 200,000 expressions per list. [BigQuery quotas](https://cloud.google.com/bigquery/quotas) give a 1 MB unresolved GoogleSQL query limit. Other engine-specific count limits are unverified. For large lists, use a lookup table and join.

## FAQ

**How do I keep a tab inside a cell?**
Use spreadsheet text with double quotes around that cell. Double each quote inside it.

**Which SQL table expressions are supported?**
See [DuckDB VALUES](https://duckdb.org/docs/stable/sql/query_syntax/values), [PostgreSQL VALUES](https://www.postgresql.org/docs/current/queries-values.html), [Snowflake VALUES](https://docs.snowflake.com/en/sql-reference/constructs/values) and [Databricks VALUES](https://docs.databricks.com/en/sql/language-manual/sql-ref-syntax-qry-select-values.html). BigQuery output uses [UNNEST](https://cloud.google.com/bigquery/docs/arrays) instead.
