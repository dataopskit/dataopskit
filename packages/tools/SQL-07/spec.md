# SQL-07 · Source schema to DDL

Generate an editable CREATE TABLE from the [DAT-03](../DAT-03/spec.md) relation. The destination table name is one editable identifier, seeded from the file basename without its extension. Replace runs of unsupported characters with underscores, prefix digit-leading names with an underscore, and cap the default at 63 ASCII characters. An empty stem falls back to `input`. The internal DuckDB relation stays `input`. A typed table name belongs to the file name it was typed for (`tableNameFor`, shared with [DAT-12](../DAT-12/spec.md)'s `ruleName`): it stays when a new delimiter or column type imports the same file again, or the same file is opened again, and a file with another name starts from its own default. Hand edits to the DDL are kept on the same terms. While the generated DDL differs from the one they were made against, `DDL_EDITS_KEPT` warns and offers to replace them; a file with another name starts with fresh DDL. #5, #147

Render columns in source order. **Unquoted identifiers when valid** is enabled by default for Snowflake and Teradata. Use dialect-specific rules to quote keywords and irregular names. Delta uses backticks and the other targets use double quotes. Double embedded delimiters. Snowflake folds unquoted names to uppercase, quotes mixed-case names and quotes each member of a case collision. Emit `QUOTED_CASE` for quoted Snowflake names that differ from their regular uppercase form. Warn when a documented Snowflake column name may fail even in quotes. PostgreSQL only unquotes regular names already in lowercase. Teradata and Delta reject case-insensitive collisions with `IDENTIFIER_COLLISION`. Teradata also checks Unicode normalization. Teradata's keyword snapshot is conservative and the target release's `SYSLIB.SQLRestrictedWords` is authoritative.

Check table and column names before emission, including PostgreSQL’s default 63-byte limit, Delta's naming restrictions and Unity Catalog's table-name rules. Invalid names produce `IDENTIFIER_UNSUPPORTED` and suppress the affected target's DDL. [Snowflake identifier resolution](https://docs.snowflake.com/en/sql-reference/identifiers-syntax), [PostgreSQL identifiers](https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-IDENTIFIERS), [Databricks names](https://docs.databricks.com/aws/en/sql/language-manual/sql-ref-names), [Teradata object names](https://docs.teradata.com/r/Lake-Working-with-SQL/SQL-Reference/SQL-Fundamentals/Basic-SQL-Syntax/Object-Names). Source files are in the [shared fixture directory](../DAT-03/fixtures). D-010/D-015

| Source | Snowflake | Databricks Delta | Teradata | PostgreSQL | References |
|---|---|---|---|---|---|
| BIGINT | NUMBER(19,0) | BIGINT | BIGINT | BIGINT | [SF] · [DB] · [TD] · [PG] |
| HUGEINT | NUMBER(38,0)¹ | DECIMAL(38,0)¹ | DECIMAL(38,0)¹ | NUMERIC(39,0) | [SF] · [DB] · [TD] · [PG] |
| DECIMAL(p,s) | NUMBER(p,s) | DECIMAL(p,s) | DECIMAL(p,s) | NUMERIC(p,s) | [SF] · [DB] · [TD] · [PG] |
| VARCHAR | VARCHAR | STRING | VARCHAR(256) CHARACTER SET UNICODE² | TEXT | [SF] · [DB] · [TD chars] · [PG] |
| DATE | DATE | DATE | DATE | DATE | [SF] · [DB] · [TD] · [PG] |
| TIMESTAMP (microseconds) | TIMESTAMP_NTZ(6) | TIMESTAMP_NTZ | TIMESTAMP(6) | TIMESTAMP(6) WITHOUT TIME ZONE | [SF] · [DB NTZ] · [TD] · [PG] |
| TIMESTAMPTZ | TIMESTAMP_TZ(6) | TIMESTAMP | TIMESTAMP(6) WITH TIME ZONE | TIMESTAMP(6) WITH TIME ZONE | [SF] · [DB] · [TD] · [PG] |
| LIST or STRUCT | VARIANT | ARRAY or STRUCT recursively | VARCHAR(256) CHARACTER SET UNICODE² as JSON text | JSONB | [SF] · [DB] · [TD chars] · [PG] |

¹ A full signed HUGEINT can require 39 digits. Without a checked full-column range within 38 digits, suppress the affected target's DDL with PRECISION_LOSS. Preserve DECIMAL precision and scale; refuse unsupported precision, including target configuration limits. For timestamps finer than microseconds, require an explicit lossy conversion or return PRECISION_LOSS. TIMESTAMPTZ represents an instant; preserve the instant in UTC. Source zone names cannot be reconstructed. Delta NTZ requires a capable runtime and table protocol. [DB NTZ] · [PG] · [SF]

² The proposed Teradata width is an editable starting point and triggers CHECK_TEXT_WIDTH. Verify serialized length for nested data and warn with SERIALIZE_JSON. When any observed text exceeds the chosen width, suppress the statement pending a wider compatible type. Generated Teradata tables use MULTISET and NO PRIMARY INDEX. Target execution, session settings and width choices remain unverified. [TD chars] · D-015

Emit NOT NULL only from an explicitly required field in an authoritative source schema. CSV, JSON, optional Parquet fields and a full sample with no missing values all yield nullable columns. Unknown source types return TYPE_UNSUPPORTED with the column name and no DDL for that target. The Phase 1 mapping above covers these fixtures; other types need explicit mappings before release. Propagate viewer import diagnostics. D-010/D-015

**Limits.** “Generated DDL is a starting schema. Check text lengths, timestamp precision, nested values, and constraints before running it in your warehouse. The file tools open Parquet files up to 512 MiB holding up to 448 MiB of data uncompressed, CSV files up to 256 MiB, and JSON or NDJSON files up to 256 MiB. A larger file is refused before it is read, rather than risk running the tab out of memory.” D-015

[SF]: https://docs.snowflake.com/en/sql-reference/data-types
[DB]: https://docs.databricks.com/aws/en/sql/language-manual/sql-ref-datatypes
[DB NTZ]: https://docs.databricks.com/aws/en/sql/language-manual/data-types/timestamp-ntz-type
[TD]: https://docs.teradata.com/r/Enterprise_IntelliFlex_VMware/SQL-Data-Types-and-Literals
[TD chars]: https://docs.teradata.com/r/Enterprise_IntelliFlex_VMware/SQL-Data-Types-and-Literals/Character-and-CLOB-Data-Types/UNICODE-Server-Character-Set
[PG]: https://www.postgresql.org/docs/current/datatype.html
