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

## An example date (#150)

**Source dialect** has a seventh choice, **An example date**. The input is then a date or time as text, not a format string. `readExample()` reads it into the same `Field` list a pattern gives, and each reading is translated with the steps above, to all six dialects and the ISO 8601 row.

**Shapes read** (after trimming surrounding white space):

| Shape | Examples | Fields |
|---|---|---|
| ISO date and date-time, `T` or space | `2026-12-12`, `2026-12-12T10:30:00.123Z`, `2026-12-12 10:30:00,5+01:00` | fraction of 1–9 digits after `.` or `,`; offset `Z`, `±HH:MM` or `±HHMM` |
| Numeric date with `/`, `.` or `-` and a 4-digit year | `03/04/2026`, `12.12.2026`, `2026/12/12`, `2026-12`, `12/2026` | year first, day first or month first |
| Two-digit year in a 3-part date | `12/12/26`, `12-Dec-26`, `Dec 12, 26` | `yy` |
| Month names, full or 3 letters, upper, lower or title case | `12 Dec 2026`, `December 12, 2026`, `2026-Dec-12`, `December 2026`, `12 Dec` | day-month-year, month-day-year, year-month-day |
| Leading weekday name | `Sat, 12 Dec 2026 10:30:00 +0000` | must match the date |
| Time, 24-hour or 12-hour | `10:30`, `9:05:00`, `3:04 PM`, `3 PM`, `03:04pm`, `3:04 p.m.` | AM/PM case and dots kept |
| Compact | `20261212`, `20261212T103000`, `20261212T1030Z` | fixed width |
| A year alone | `2026` | `yyyy` |

Rules:

- **Zero padding** follows the digits: `3/4/2026` gives `d/M/yyyy`, `03/4/2026` gives `dd/M/yyyy`. A day, month or hour of 10 or more can't show padding; the tool assumes zeros and says so (`PADDING_ASSUMED`), except in ISO 8601 (`2026-12-12`, `2026-12`) and compact shapes, which always pad.
- **More than one reading.** Every order that gives a valid date is a reading: `03/04/2026` (day first, month first), `12-12-2026` (both, though they name the same day), `12/12/26` (year, day or month first). The page lists them and shows formats only after the user chooses one; nothing is preselected. Readings that are not a valid date (`13/04/2026` month first, 30 February) are dropped. Two-part numeric dates need a 4-digit year, since `12/03` could be day-month or month-day with no year.
- **Two-digit years** become a two-digit year token (`yy`, `YY`, `%y`) with `TWO_DIGIT_YEAR`: formatting writes the same two digits, but dialects pick the century differently when reading such text back. The date is taken as 20xx, or 19xx when only that matches a weekday name.
- **May** is both the full and short name: the tool follows the weekday name's form, else assumes the short form, and says so (`NAME_FORM_ASSUMED`).
- **A time with no date** gives a time-only format (`TIME_ONLY`).
- **Epoch numbers** (10 or 13 digits) are refused with `EPOCH_NUMBER`; the page links to the Unix Epoch Converter.
- **Not recognised.** `UNREADABLE_PART` quotes the first part that can't be read and its position (an unknown word such as `at`, a symbol, text after the time). `NOT_A_DATE` says why no reading is a valid date (`"13" is not a month`, `February 2026 has 28 days`, a weekday that doesn't match). Nothing partial is returned.
- **Round-trip check.** Each reading is a fixed instant (`makeInstant()` derives day of year and week numbers; offset from the text, else UTC). Every target's sample is rendered for that instant with the target's precision. If it is not exactly the pasted text, the target gets `ROUND_TRIP` and is at least **Check notes**. Reasons include `Z` (only Java/Spark `XXX` print it; the note suggests a quoted `Z`), 9 fraction digits in a 6-digit dialect, upper- or lower-case names in Java, and unpadded fields in BigQuery. A reading that does not print itself back from its own fields is dropped as a reader bug.
- **Pasted under a dialect.** If the input reads as an example date, a dialect source refuses it with `LOOKS_LIKE_A_DATE` and the page offers **Use An example date**. An epoch number gets `EPOCH_NUMBER`. Format strings never read as dates, because any letters other than month, weekday, `T`, `Z` and AM/PM names make the example unreadable.
- **Scope.** Formatting only: the page says next to the result that reading text into a date (`TO_DATE`, `strptime`) can follow different rules. Names and AM/PM are English. Not read: ordinal suffixes (`12th`), zone names (`UTC`, `EST`), `±HH` offsets, ISO week and ordinal dates, a year after the time (`Sat Dec 12 10:30:00 2026`), and 12- or 14-digit compact date-times.
- **Shared links** leave the example out by default, as for format strings (`shareInput: "opt-in"`).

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

“Formatting only, English names, one fixed sample instant. Patterns that agree on the sample can still differ on other dates; those are flagged.” An example date is read in the shapes above only. 2 KiB input.

## Tests

`logic.test.ts`: 15 real-world fixtures across all six dialects (`fixtures.json`, pattern, status and sample per target); round trips for every fixture and for each documented element of each dialect; quoting in and out per dialect; unknown tokens; unterminated quotes; empty, over-limit (UTF-8 bytes) and at-limit input; each lint; precision, padding, case and Z differences; read-back mismatch; no clock in `logic.ts`. Example dates (#150): 12 fixtures with every reading (`fixtures-examples.json`); each shape, padding, ambiguity, two-digit years, weekdays, May, time only, epoch numbers, unreadable parts, the round-trip check, dates pasted under a dialect, and `makeInstant` week numbers across year ends. `tests/e2e/sql-12.spec.ts`: translate, token table, invalid input, share without input by default (format string and example), an example date with two readings, `LOOKS_LIKE_A_DATE` with its switch, `ROUND_TRIP`, the epoch link, zero CSP violations and a clean network audit.
