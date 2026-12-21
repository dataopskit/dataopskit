## Translate a date format string

1. Choose the **source dialect**: Snowflake, Spark / Databricks, Java `DateTimeFormatter`, Python `strftime`, BigQuery or PostgreSQL `to_char`.
2. Paste the format string, for example `YYYY-MM-DD HH24:MI:SS` or `yyyy-MM-dd'T'HH:mm:ss.SSSXXX`.
3. The result updates once you stop typing; **Translate format** runs at once. Each dialect shows the translated pattern, its output for one fixed timestamp, and a status: **Exact**, **Check notes** (it works but some output differs) or **Incomplete** (a token has no equivalent and was left out).
4. Read the token table to see what every token means and how each dialect writes it. Copy the pattern you need.

## Work out the format of a date you have

1. Choose **An example date** as the source dialect.
2. Paste a date or time as it appears in your data, such as `2026-12-12 10:30:00`, `03/04/2026` or `Sat, 12 Dec 2026 10:30:00 +0000`.
3. If the date can be read more than one way, such as `03/04/2026` (3 April or 4 March), choose the reading you meant. The tool never picks one for you.
4. Each dialect shows the format and what it prints for your date. A format that doesn't give back your exact text is marked **Check notes** or **Incomplete**, with a `ROUND_TRIP` note.

Pasting a date with a dialect selected shows `LOOKS_LIKE_A_DATE` and a button to switch. A 10- or 13-digit number is an epoch, not a formatted date: use the [Unix Epoch Converter](/tools/unix-epoch-converter/).

These formats write dates as text (`TO_CHAR`, `strftime`). Reading text into a date (`TO_DATE`, `strptime`) can follow different rules.

Every format-string example uses the same instant, Thursday 7 March 2024 at 15:04:05.123456789, UTC−05:00 (America/New_York, EST), so you can compare the outputs side by side. The tool reads no clock.

## Worked examples

- **Snowflake to Spark.** `YYYY-MM-DD"T"HH24:MI:SS.FF3TZH:TZM` becomes `yyyy-MM-dd'T'HH:mm:ss.SSSxxx` in Spark and Java, `%Y-%m-%dT%H:%M:%E3S%Ez` in BigQuery, and `YYYY-MM-DD"T"HH24:MI:SS.MSTZH:TZM` in PostgreSQL. Python gets `%Y-%m-%dT%H:%M:%S.%f%:z` with a warning: `%f` always prints 6 digits, so trim the string for milliseconds.
- **The week-year bug.** Java `YYYY-MM-dd` prints 2025-12-30 for 30 December 2024, because `YYYY` is the week-based year. The tool flags it, and Spark 3 does not accept `Y` at all. Use `yyyy`.
- **An example date.** `2026-12-12` gives `YYYY-MM-DD` in Snowflake and PostgreSQL, `yyyy-MM-dd` in Spark and Java, and `%Y-%m-%d` in Python and BigQuery. `3/4/2026` keeps the missing zeros: `d/M/yyyy` in Java, `FMDD/FMMM/YYYY` in PostgreSQL, and BigQuery, which has no unpadded day or month, is marked Incomplete.
- **PostgreSQL padding.** `Month DD, YYYY` prints `March     07, 2024`: `Month` is blank-padded to 9 characters. Every other dialect prints `March 07, 2024`, so the tool marks them **Check notes**. `FMMonth` removes the padding and translates exactly.

## Gotchas

- **`MM` and `mm`.** `MM` is the month everywhere except Python and BigQuery, where it is `%m`. In Java and Spark `mm` is minutes; Snowflake and PostgreSQL write minutes as `MI`, Python and BigQuery as `%M`. The tool warns when minutes appear in a date without an hour, or a month follows an hour and a colon.
- **`HH` means different things.** In Snowflake `HH` is the 24-hour clock (same as `HH24`). In PostgreSQL `HH` is the 12-hour clock (same as `HH12`).
- **`DD` in Java is the day of the year** (67 on 7 March). The day of the month is `dd`.
- **12-hour clocks need AM/PM.** `hh`, `HH12`, `%I` without `a`, `AM` or `%p` print 3 for both 03:00 and 15:00.
- **Fraction digits.** Snowflake and Java hold nanoseconds (9 digits); Spark, Python, BigQuery and PostgreSQL hold microseconds (6). `FF9` → Spark prints `123456000`. BigQuery writes fractions only together with seconds, as `%E3S`, so a fraction after a comma has no BigQuery form.
- **Quoting literal text.** Java and Spark quote text as `'T'` and write a quote as `''`. Snowflake and PostgreSQL quote text as `"T"`; PostgreSQL escapes a quote inside as `\"`, and Snowflake documents no escape, so a double quote is left out and flagged. Python and BigQuery copy text as is and write a percent sign as `%%`. Unquoted letters in Snowflake and PostgreSQL can turn into elements, so the tool quotes every letter it writes.
- **Z for UTC.** Java `XXX` prints `Z` at UTC; Snowflake, PostgreSQL, Python and BigQuery print `+00:00`. The tool warns.
- **Two-digit years.** `12/12/26` can be read three ways, and `26` can be 1926 or 2026 when text is read back into a date. Each dialect picks the century in its own way, so prefer four-digit years.
- **Non-portable Python codes.** `%-d`, `%e`, `%k` and `%s` come from the platform C library, not Python, and fail on Windows.

## FAQ

**Why is a result Incomplete?**
At least one token has no equivalent in that dialect, such as a full weekday name in Snowflake or a quarter in Python. It was left out of the pattern, and the note says what to use instead, often a SQL function such as `DAYOFYEAR()`.

**Why does a pattern show Check notes when its sample looks the same?**
Two patterns can agree on 7 March 2024 and differ on other dates, for example a week-based year near New Year or `%Y` before year 1000. The note says which dates differ.

**Does it check parsing too?**
No. It models formatting (`TO_CHAR`, `date_format`, `strftime`, `FORMAT_TIMESTAMP`). Parsers are more lenient about widths and case, and some letters work only for formatting, as noted.

**Why does an example date show two readings?**
`03/04/2026` is 3 April in most of the world and 4 March in the US, and nothing in the text says which. Choose the one your data uses. `12-12-2026` also has two readings, day first and month first, even though both are 12 December: the format matters for other dates.

**Why is a format marked Check notes for my example?**
Formatting your date with it does not give back your exact text. Common causes: `Z` for UTC, which only Java and Spark print (quote it as text if your values are always UTC), 9 fraction digits in a dialect that holds 6, and upper-case month names in Java.

**Is ISO 8601 a format string?**
No. The ISO 8601 row shows the notation (`YYYY-MM-DDThh:mm:ss±hh:mm`) for reference; no function accepts it.

## References

Element meanings come from each dialect's own reference:
[Snowflake date and time formats](https://docs.snowflake.com/en/sql-reference/functions-conversion#date-and-time-formats-in-conversion-functions),
[Spark datetime patterns](https://spark.apache.org/docs/latest/sql-ref-datetime-pattern.html),
[Java DateTimeFormatter](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/time/format/DateTimeFormatter.html),
[Python strftime format codes](https://docs.python.org/3/library/datetime.html#format-codes),
[BigQuery format elements](https://cloud.google.com/bigquery/docs/reference/standard-sql/format-elements#format_elements_date_time),
[PostgreSQL to_char patterns](https://www.postgresql.org/docs/current/functions-formatting.html#FUNCTIONS-FORMATTING-DATETIME-TABLE) and
[RFC 3339](https://www.rfc-editor.org/rfc/rfc3339) for the ISO 8601 profile.

Input stays in this page. It is not saved to browser storage, and share links leave it out unless you tick **Include input in link**.

## Related tools

Use the [Unix Epoch Converter](/tools/unix-epoch-converter/) for epoch seconds to nanoseconds, the [UTC & Timezone Converter](/tools/utc-timezone-converter/) for offsets and DST, or [SQL Studio](/tools/sql-studio/) to try a format on your own data.
