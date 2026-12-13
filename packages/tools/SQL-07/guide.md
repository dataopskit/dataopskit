## How to use

1. Drop a Parquet, CSV or JSON file anywhere on this page, or click **Choose a file**. To see how it works first, click **Try a Parquet sample**.
2. Pick a **Target**, then review the **Table name** and identifier quoting.
3. Read the notes above the DDL, edit the statement in place if you need to, and click **Copy DDL**. Your edits stay while the same file is open. If a later change alters the generated DDL, a note says so and **Replace with the new DDL** swaps your edits for it.
4. Switch to **Preview** or **Profile** to check the data behind each type.

## Examples

**Parquet keeps its declared types.** `DECIMAL(10,2)` becomes `NUMBER(10,2)` in Snowflake and `NUMERIC(10,2)` in PostgreSQL. A `TIMESTAMPTZ` instant becomes `TIMESTAMP_TZ(6)` in Snowflake and `TIMESTAMP` in Delta.

**CSV money and timestamps.** In the CSV sample, `amount` (`129.90`) is `DECIMAL(6,2)` and `ordered_at` (`2026-11-02T09:15:00Z`) is `TIMESTAMPTZ`, so PostgreSQL gets `NUMERIC(6,2)` and `TIMESTAMP(6) WITH TIME ZONE`. The precision comes from the data: widen it in the editor if new values can be larger. If a guess is wrong, change the column's type in the **Preview** tab and the DDL follows.

**Nested values.** A `LIST<VARCHAR>` column becomes `ARRAY<STRING>` in Delta, `VARIANT` in Snowflake, `JSONB` in PostgreSQL and JSON text in Teradata.

**Name the destination.** For `orders.csv`, the table name starts as `orders`. The field accepts a single table name. A name you type stays while the same file is open, including when you change the delimiter or a column type; a file with another name starts from its own. Snowflake and Teradata start with **Unquoted identifiers when valid** enabled. Reserved words, Unicode and names with spaces are quoted. Snowflake folds unquoted names to uppercase and preserves mixed-case names with quotes. Turn the option off for quoted spelling throughout the statement.

## Gotchas

- **NOT NULL comes only from the file's schema.** A Parquet field declared REQUIRED gets `NOT NULL`. CSV and JSON columns stay nullable, even when every value is present.
- **Teradata text starts at `VARCHAR(256) CHARACTER SET UNICODE`.** It's a starting point to edit. If any value in the file is longer, measured in UTF-16 units as Teradata counts them, the page refuses with `TEXT_TOO_WIDE` instead of generating DDL that would cut your data. Teradata has no `BOOLEAN` type, so it refuses boolean columns. For a CSV `true`/`false` column, set the type to `VARCHAR` in the **Preview** tab, or edit the statement (a `BYTEINT` holding 0 or 1 is common).
- **Names a target can't hold stop that target only.** PostgreSQL truncates names over 63 bytes (checked in UTF-8), and Delta without column mapping rejects spaces and `, ; { } ( ) =` in names. The affected target shows `IDENTIFIER_UNSUPPORTED`.
- **Precision is never dropped quietly.** Nanosecond timestamps and 128-bit integers that may need 39 digits are refused with `PRECISION_LOSS`.
- **CSV types are inferred.** Decimals, floating-point numbers with an exponent, dates, timestamps and Booleans get their own types; a column with any value that doesn't fit stays text. Check them in the **Preview** tab before you copy the DDL.

## FAQ

**Is my file uploaded?** No. The schema and the width checks run in the local engine in this tab. Check DevTools → Network: only the site's own files load.

**Can I run the DDL here?** No. Copy it and run it in your warehouse after checking it. Generated DDL is a starting schema.

**Does it work offline?** Yes, once you have clicked **Make available offline** in the header and it says **Ready**.
