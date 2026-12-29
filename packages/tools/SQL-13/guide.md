## Map types between warehouses

1. Choose **From** and **To**: Snowflake, Databricks Delta, BigQuery, PostgreSQL, Teradata or DuckDB. **Swap** reverses them.
2. Paste types, one per line (`NUMBER(12,2)`), or `column_name TYPE` lines. A whole `CREATE TABLE` works too, on one line or many: constraints, defaults, comments and table clauses are left out.
3. The result updates once you stop typing; **Map types** runs at once. Each line gets the target type and a rating, with the reason:
   - **Exact:** every value fits and behaves the same.
   - **Check precision:** some values may not fit, or fractional digits are cut off. Check the data before you load it.
   - **Behaves differently:** values load, but comparisons, padding or time zones work differently.
   - **No equivalent:** the target has no such type. The tool proposes the usual stand-in.
4. Copy the **column list** into your `CREATE TABLE`, or open the **reference matrix** below the result to compare one type on all six platforms.

If two column names conflict, the mapper shows their positions in the output and disables **Copy column list**. Rename one in the input. For example, [PostgreSQL](https://www.postgresql.org/docs/current/sql-syntax-lexical.html) `id` and `"ID"` become `"id"` and `"ID"` in [Snowflake](https://docs.snowflake.com/en/sql-reference/identifiers-syntax) under its default settings. For Teradata, the check treats names differing only in case as a possible conflict. Quoted name behaviour there is unverified.

Only types are read: the tool never sees your data, so it says what to check, not what the data holds.

## Worked examples

- **Teradata to Snowflake (the sample).** `VARCHAR(200) … NOT CASESPECIFIC` becomes `VARCHAR(200)`, rated **Behaves differently**: Teradata compared those values ignoring case, and Snowflake compares them case-sensitively, so a join on names can match fewer rows. `CHAR(2)` is blank-padded in Teradata and not in Snowflake. A bare `NUMBER` has no fixed scale, so the tool proposes `NUMBER(38,9)` and asks you to check it.
- **Snowflake to Databricks.** Every Snowflake integer type is `NUMBER(38,0)`, so `INT` becomes `DECIMAL(38,0)`. If every value fits in 19 digits, `BIGINT` is smaller; check `MAX(ABS(col))` first. `TIMESTAMP_NTZ` keeps 9 fractional digits by default, and Databricks keeps 6.
- **PostgreSQL to BigQuery.** `numeric` without precision becomes `NUMERIC(38,9)`, with a precision check. `timestamptz` becomes `TIMESTAMP`, `timestamp` becomes `DATETIME`, and `text[][]` has no equivalent, since BigQuery does not allow an array of arrays.

## Type mapping Gotchas

- **Bare DECIMAL means something different everywhere.** Snowflake `NUMBER` is `(38,0)`, Databricks `DECIMAL` is `(10,0)`, BigQuery `NUMERIC` is `(38,9)`, DuckDB `DECIMAL` is `(18,3)`, Teradata `DECIMAL` is `(5,0)` (unverified), and PostgreSQL `numeric` has no limit at all.
- **Decimals wider than 38 digits.** PostgreSQL allows 1,000 digits and BigQuery `BIGNUMERIC` about 76; the others stop at 38. The tool keeps the decimal places first, since a shorter fraction changes ordinary values such as 12.34: PostgreSQL `NUMERIC(40,2)` becomes `NUMBER(38,2)` in Snowflake, with 36 digits before the point instead of 38. It shortens the fraction only when fewer than 29 digits would be left before the point: `BIGNUMERIC(76,38)` becomes `NUMBER(38,9)`. The note under the type names every digit given up.
- **Three kinds of timestamp.** A wall-clock time (`TIMESTAMP_NTZ`, `DATETIME`, PostgreSQL `timestamp`), a point in time (`TIMESTAMP_LTZ`, Databricks `TIMESTAMP`, BigQuery `TIMESTAMP`, `timestamptz`), and a point in time with its offset (`TIMESTAMP_TZ`, Teradata `WITH TIME ZONE`). PostgreSQL `timestamptz` does not keep the offset, despite its name.
- **Bare Snowflake TIMESTAMP** follows the `TIMESTAMP_TYPE_MAPPING` parameter: `TIMESTAMP_NTZ` unless someone changed it.
- **Float widths.** Snowflake and Teradata `FLOAT` are 8 bytes, Databricks `FLOAT` is 4 bytes, and BigQuery has only `FLOAT64`.
- **128-bit integers** (DuckDB `HUGEINT`) can need 39 digits; only PostgreSQL `NUMERIC(39,0)` holds every value.
- **Teradata has no BOOLEAN.** `BYTEINT` holding 0 or 1 is the usual stand-in, as in Schema to DDL.
- **Nested types.** Snowflake `ARRAY` and `OBJECT` hold `VARIANT` values, so element types are not checked. BigQuery has no `MAP`, and PostgreSQL and Teradata have no anonymous struct: those become `ARRAY<STRUCT<key, value>>`, `JSONB` or `JSON`.
- **Delta table features.** A `TIMESTAMP_NTZ` or `VARIANT` column needs a Delta table feature, which older readers cannot read.

## FAQ

**Why is a type rated Check precision when my data fits?**
The rating is about the type, not the data: the target cannot hold every value the source type allows. If your largest value fits, the mapping is safe for that data.

**Does it read my data or run SQL?**
No. It parses type names in this page only. Nothing is sent anywhere, and share links leave the types out unless you tick **Include input in link**.

**Why does Snowflake get TIMESTAMP_TZ for a point in time?**
It matches Schema to DDL. `TIMESTAMP_TZ` keeps the offset of the session that loads each value. `TIMESTAMP_LTZ` is the alternative: it stores UTC and shows each reader their own time zone. The note under the type says so.

**Which types are not covered?**
Spatial types, ranges, PostgreSQL enums and domains, Teradata `PERIOD` and user-defined types, and collations. They are reported as not read.

## References

Type facts come from each vendor's documentation, checked on 2026-12-06:
[Snowflake data types](https://docs.snowflake.com/en/sql-reference/intro-summary-data-types) ([numeric](https://docs.snowflake.com/en/sql-reference/data-types-numeric), [text](https://docs.snowflake.com/en/sql-reference/data-types-text), [date and time](https://docs.snowflake.com/en/sql-reference/data-types-datetime)),
[Databricks data types](https://docs.databricks.com/aws/en/sql/language-manual/sql-ref-datatypes) ([TIMESTAMP_NTZ](https://docs.databricks.com/aws/en/sql/language-manual/data-types/timestamp-ntz-type), [VARIANT](https://docs.databricks.com/aws/en/sql/language-manual/data-types/variant-type), [table features](https://docs.databricks.com/aws/en/tables/features/feature-compatibility)),
[BigQuery data types](https://cloud.google.com/bigquery/docs/reference/standard-sql/data-types),
PostgreSQL [numeric](https://www.postgresql.org/docs/current/datatype-numeric.html), [character](https://www.postgresql.org/docs/current/datatype-character.html) and [date/time](https://www.postgresql.org/docs/current/datatype-datetime.html) types,
[DuckDB data types](https://duckdb.org/docs/stable/sql/data_types/overview) and
[Teradata documentation](https://docs.teradata.com/). The Teradata defaults (DECIMAL(5,0), text widths, interval precision, NOT CASESPECIFIC) are marked unverified: the Teradata pages could not be read when this was written.

## Related tools

Use [Schema to DDL](/tools/schema-to-ddl/) to write a whole `CREATE TABLE` from a Parquet, CSV or JSON file, and the [Date Format String Translator](/tools/date-format-translator/) for format strings across the same platforms.
