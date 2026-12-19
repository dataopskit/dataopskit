# SQL formats for pasted values

Checked 2026-12-19. List generation and escaping use the same helper as DAT-21. INSERT treats every cell as a text literal. Table names are restricted to simple dotted components, and headers are quoted individually.

- [PostgreSQL lexical structure](https://www.postgresql.org/docs/current/sql-syntax-lexical.html) with standard_conforming_strings enabled and [DuckDB string literals](https://duckdb.org/docs/stable/sql/data_types/literal_types.html) use doubled quotes.
- [Snowflake text literals](https://docs.snowflake.com/en/sql-reference/data-types-text) require escaped backslashes. Double embedded single quotes.
- [Databricks strings](https://docs.databricks.com/en/sql/language-manual/data-types/string-type.html) and [GoogleSQL lexical rules](https://cloud.google.com/bigquery/docs/reference/standard-sql/lexical) use backslash escapes in the standard modes targeted here. Alternative session settings are unverified.
- [Snowflake list size](https://docs.snowflake.com/en/sql-reference/constructs/where) and [BigQuery query size](https://cloud.google.com/bigquery/quotas) inform the shared warnings. The 10,000-item reminder is a local performance suggestion. Other hard caps are unverified.

See the guide for table-expression sources. DuckDB is the only dialect executed by the test suite.
