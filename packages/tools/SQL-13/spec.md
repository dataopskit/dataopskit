# SQL-13 · Warehouse data type mapper

Map column types between Snowflake, Databricks Delta, BigQuery, PostgreSQL, Teradata and DuckDB, and flag precision, time zone and compatibility pitfalls (#116). Types only: no data is read.

## Model

1. **Parse** each line in the source platform's grammar (`parseType()`): words and bracketed numbers up to a delimiter, matched against that platform's alias table; `ARRAY<…>`, `STRUCT<…>`, `MAP<…>`, `STRUCT(…)`, `OBJECT(…)` and `type[]` recurse up to `MAX_NESTING_DEPTH` (64 levels). Teradata `CHARACTER SET` and `[NOT] CASESPECIFIC` are read and dropped. Precision and declared character lengths (including PostgreSQL `varchar(n)` and `char(n)` up to 10,485,760) are checked against the platform's maximum.
2. The result is a neutral `TypeSpec`: integer (bits, signed), decimal (precision and scale, or unconstrained), float (32 or 64), boolean, string and binary (length, fixed), date, time (precision, zone), timestamp (precision; `none`, `instant` or `offset`), interval (year-month, day-time or mixed), JSON, array, struct, map, UUID. Source-side notes (bare `DECIMAL` defaults, Snowflake `INT` = `NUMBER(38,0)`, `TIMESTAMP_TYPE_MAPPING`, Teradata case) travel with it.
3. **Render** it for the target (`mapSpec()`). Every loss adds a note with a level; the line's rating is the worst level: `exact` < `precision-check` < `behavior-diff` < `unsupported`. `info` notes never change the rating.
4. `mapTypes()` reads a list, or a `CREATE TABLE`. Columns are split at commas outside brackets, quotes and comments, so line breaks do not matter (#128); outside a `CREATE TABLE`, a line break also ends a type. If a comma is missing between two lines that each read as a column, they stay two columns. It skips `CREATE`, constraint and table-clause lines, drops comments, `DEFAULT`, `COLLATE`, `NOT NULL` and similar trailing clauses, and reads `name TYPE` when the whole line is not a type. A line that is not a column and starts a table-level `CHECK (…)`, `OPTIONS (…)`, `COMMENT '…'`, `COMMENT = '…'`, `COMMENT ON …` or `TABLESPACE name` is skipped rather than reported, so a column named `comment` or `options` still maps. It returns one row per column or type, with the line it starts on, and a column list.
   In the column list, a name is quoted for the target (`"…"`, or backticks for BigQuery and Databricks) when it is not a plain identifier, is a common reserved word (`order`, `date`, `user`…; not every platform's full list), or was quoted in the source with mixed case. An unquoted reserved word takes the target's fold (upper case in Snowflake, lower in PostgreSQL), so it names the same column as before; plain unquoted names normally stay unquoted. For [PostgreSQL](https://www.postgresql.org/docs/current/sql-syntax-lexical.html) and [Snowflake](https://docs.snowflake.com/en/sql-reference/identifiers-syntax) the mapper also preserves significant quoted case and quotes both original names when different folding rules would collapse them. The final check includes generated names. It conservatively compares the other targets without regard to case (Teradata quoted behaviour unverified). Conflicts keep the preview visible and disable Copy.
5. The **reference matrix** renders 30 fixed concepts on all six platforms with the same `render()`.

**Wide decimals.** A decimal wider than the target's 38 digits keeps its scale while at least 29 digits (or all of them, if the source has fewer) are left before the point; only then is the scale shortened, never below 9. `DECIMAL_TOO_WIDE` names every digit given up, on either side of the point. The same note covers BigQuery, whose BIGNUMERIC allows 38 on each side.

## Agreement with SQL-07

For the DuckDB types SQL-07 maps, SQL-13 writes the same text for Snowflake, Databricks, Teradata and PostgreSQL (tested in `logic.test.ts`): `NUMBER(19,0)` for BIGINT, `TIMESTAMP_NTZ(6)`/`TIMESTAMP_NTZ`/`TIMESTAMP(6)`/`TIMESTAMP(6) WITHOUT TIME ZONE` for TIMESTAMP, `TIMESTAMP_TZ(6)` for TIMESTAMPTZ, `VARCHAR(256) CHARACTER SET UNICODE` for Teradata text, and BYTEINT for TINYINT. Where SQL-07 refuses (HUGEINT over 38 digits, Teradata BOOLEAN, nanosecond timestamps), SQL-13 maps with a `precision-check` or `unsupported` rating instead, because it never sees the data.

## Vendor facts

Checked against the vendor documentation on 2026-12-06 (links in `guide.md`):

| Fact | Status |
|---|---|
| Snowflake NUMBER max 38 digits, bare NUMBER = (38,0); INT, BIGINT … BYTEINT = NUMBER(38,0) | Confirmed |
| Snowflake FLOAT, FLOAT4, FLOAT8, DOUBLE, REAL are 64-bit | Confirmed |
| Snowflake TIME and TIMESTAMP precision 0–9, default 9; bare TIMESTAMP follows TIMESTAMP_TYPE_MAPPING (default NTZ) | Confirmed |
| Snowflake INTERVAL YEAR TO MONTH and day-time column types exist | Confirmed |
| Snowflake VARCHAR cap 134,217,728 bytes; default length 16,777,216 | Confirmed (not used for a rating) |
| Databricks bare DECIMAL = (10,0), max 38; FLOAT is 4 bytes; TIME type exists | Confirmed |
| Databricks TIMESTAMP_NTZ needs the timestampNtz feature (automatic on a new table only) | Confirmed |
| Databricks TIMESTAMP_NTZ(p) up to 9 | Documented; this tool still treats Databricks as microseconds and says so |
| Databricks VARIANT: Runtime 15.3+ (15.4 LTS for Delta read and write), variantType feature | Confirmed (pages differ on 15.3 and 15.4) |
| Databricks INTERVAL storage in Delta tables | Not found; not claimed |
| BigQuery INT64 aliases; NUMERIC (38,9) with S ≤ 9, P ≤ S+29; BIGNUMERIC ≈76.8 digits, S ≤ 38, P ≤ S+38 | Confirmed |
| BigQuery FLOAT64 only; DATETIME has no zone; TIMESTAMP and TIME in microseconds; INTERVAL in Preview | Confirmed |
| BigQuery has no array of arrays and no MAP | Confirmed |
| PostgreSQL numeric declared max 1000; unconstrained up to 131,072 + 16,383 digits; NaN and Infinity | Confirmed |
| PostgreSQL timestamptz keeps no offset; time precision 0–6; text cannot hold NUL; varchar(n) max 10,485,760 | Confirmed |
| DuckDB bare DECIMAL = (18,3), max 38; HUGEINT 128-bit | Confirmed |
| Teradata: no BOOLEAN (as SQL-07), bare DECIMAL = (5,0), VARCHAR UNICODE 32,000 characters, VARBYTE 64,000 bytes, interval leading precision default 2 (max 4), NOT CASESPECIFIC default in Teradata mode, precision max 6 | **Unverified**: docs.teradata.com could not be read; notes say so |

## Limits

See `tool.ts`: 200 lines, 16 KiB, 64 nesting levels; types only; spatial, range, enum, domain, PERIOD and user-defined types are not covered.
