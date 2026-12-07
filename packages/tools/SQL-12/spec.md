# SQL-12 · Date format string translator

Translate a date/time **format string** between Snowflake, Spark/Databricks, Java `DateTimeFormatter`, Python `strftime`, BigQuery and PostgreSQL `to_char`, with ISO 8601 notation as a reference row (#109). Formatting semantics only.

## Model

1. **Tokenize** the source in its own grammar (`tokenize()` in `logic.ts`):
   - Java/Spark: runs of one letter, `'text'` literals with `''` for a quote, `[ ]` optional markers (dropped with `OPTIONAL_SECTION`), `{ } #` reserved. `pp` before `d`, `H` or `h` is the Java space-pad modifier.
   - Snowflake: case-insensitive longest match against the element list; `"text"` literals.
   - PostgreSQL: longest match, upper or lower case (names also in Title case, which sets output case); `"text"` literals with `\` escapes inside and `\"` outside; `FM` prefix (applied to the next pattern), `FX`/`TM` noted and not translated; `TH`/`th` ordinal suffix; `TZH:TZM` and `TZHTZM` merged into one offset.
   - Python/BigQuery: `%` directives, `%%` literal. BigQuery `%E<n>S`/`%E*S` become seconds, `.` and a fraction, with `<n>` at most two digits (`%E0S` to `%E99S`); a longer count is an unknown element, so a crafted pattern cannot ask for a huge fraction (#179); composites (`%F %T %D %R %c %x %X`) expand. Python `%-x`/`%#x` and C-library codes are accepted with `NON_PORTABLE`.
2. Each field token maps to a dialect-neutral **Field** (`year` with width and basis cal/ISO/locale, `monthName` with case and padding, `offset` with style and Z, …). Two fields are equivalent only if `fieldKey()` matches.
3. Each **target** emits code per Field, or `none` with a reason (`NO_EQUIVALENT`). An emitter may substitute a near field (`as`) with a note (`WEEK_YEAR_LOCALE`, `FRACTION_PRECISION`, `OFFSET_Z`, `YEAR_PADDING`, …).
4. Two checks catch anything an emitter did not explain:
   - **Sample check.** Both fields are rendered for the fixed sample with each dialect's fraction precision; a different output, or a different field with the same output, is `OUTPUT_DIFFERS`/`FRACTION_PRECISION`.
   - **Read-back check.** The emitted pattern is re-tokenized in the target; a different field sequence (e.g. `MM` + `M` = `MMM`) is `REREAD_MISMATCH`.
5. Status per target: `incomplete` if any token is missing or unknown, else `lossy` if any warning, else `exact`. Info notes do not change the status.

Literals are merged before quoting so adjacent quoted runs never form an escaped quote (`'T''Z'`).

## Sample instant

Thursday 2024-03-07 15:04:05.123456789 at −05:00 (America/New_York, EST; DST starts 2024-03-10). Derived values (day of year 67, ISO week 10, `%U` 09, `%W` 10, Julian day 2460377) are constants in `SAMPLE`, cross-checked against `Date.UTC` in the tests. No clock is read.

Fraction precision used for rendering: Snowflake 9, Java 9, Spark 6, Python 6, BigQuery 6 (TIMESTAMP), PostgreSQL 6.

## Source-level lints

`WEEK_YEAR` (week-based year beside month/day), `DAY_OF_YEAR` (Java/Spark `D` beside a month), `MINUTE_NOT_MONTH`, `MONTH_NOT_MINUTE`, `HOUR12_NO_MERIDIEM`, `MERIDIEM_WITH_24H`, `UNQUOTED_LETTER` (Snowflake/PostgreSQL), `NOT_A_SNOWFLAKE_ELEMENT` (`MONTH`/`DAY`), `SPARK_UNSUPPORTED`, `UNKNOWN_TOKEN`.

## References and verification

| Dialect | Reference | Notes |
|---|---|---|
| Snowflake | [Date and time formats in conversion functions](https://docs.snowflake.com/en/sql-reference/functions-conversion#date-and-time-formats-in-conversion-functions) | Element list read 2026-12-05, including `MO`, `ME`, `H24`, `H12`, `S`, `Y`, `UUUU`, `FF0–FF9`, `TZH:TZM`, `TZHTZM`, `TZH`. Literals in double quotes; no documented escape for a double quote inside. `MON`/`MMMM` print title case (docs example). The single-letter meridiem element is not modelled. |
| Spark | [Datetime patterns](https://spark.apache.org/docs/latest/sql-ref-datetime-pattern.html) | Read 2026-12-05 (4.x page). `E F q Q` are formatting-only per the page. **Unverified:** the page does not list `Y w W u e c`; that Spark 3 fails on them (unless `spark.sql.legacy.timeParserPolicy=LEGACY`) is from Spark's `DateTimeFormatterHelper` source, not the docs. |
| Java | [DateTimeFormatter](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/time/format/DateTimeFormatter.html) | Pattern letters and counts per the "Patterns for Formatting and Parsing" table. Locale output (names, `a`, `w`, `e`) assumes en-US. |
| Python | [strftime and strptime format codes](https://docs.python.org/3/library/datetime.html#format-codes) | `%:z` added for `strftime()` in 3.12 (page note). `%-d`, `%e`, `%k`, `%l`, `%s`, `%C`, `%F`, `%T`, `%D`, `%R` are platform C-library codes, not Python. |
| BigQuery | [Format elements for date and time parts](https://cloud.google.com/bigquery/docs/reference/standard-sql/format-elements#format_elements_date_time) | `%Y` drops leading zeros; `%E4Y` pads. `%P` is formatting-only. `%Z` printing (`UTC-5` in the docs example) is not treated as an abbreviation. **Unverified:** whether `%E*S` trims trailing zeros. No unpadded month/day/hour element is documented. |
| PostgreSQL | [Template patterns for date/time formatting](https://www.postgresql.org/docs/current/functions-formatting.html#FUNCTIONS-FORMATTING-DATETIME-TABLE) | `HH` = `HH12`; `MONTH`/`DAY` blank-padded to 9; `FM` affects only the next pattern. `FF1–FF6` added in [PostgreSQL 13](https://www.postgresql.org/docs/13/release-13.html). **Unverified:** zero-padding of `WW`, `RM` padding, and `TZ` output for `timestamp without time zone`. |
| ISO 8601 | [RFC 3339](https://www.rfc-editor.org/rfc/rfc3339), [ISO 8601](https://www.iso.org/iso-8601-date-and-time-format.html) | Notation only (`YYYY-MM-DDThh:mm:ss.sss±hh:mm`, week dates `YYYY-Www-D`). The ISO text itself was not read (paywalled). |

## Limits

“Formatting only, English names, one fixed sample instant. Patterns that agree on the sample can still differ on other dates; those are flagged.” 2 KiB input.

## Tests

`logic.test.ts`: 15 real-world fixtures across all six dialects (`fixtures.json`, pattern, status and sample per target); round trips for every fixture and for each documented element of each dialect; quoting in and out per dialect; unknown tokens; unterminated quotes; empty, over-limit (UTF-8 bytes) and at-limit input; each lint; precision, padding, case and Z differences; read-back mismatch; no clock in `logic.ts`. `tests/e2e/sql-12.spec.ts`: translate, token table, invalid input, share without input by default, zero CSP violations and a clean network audit.
