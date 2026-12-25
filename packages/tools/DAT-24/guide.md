## How to use

Open a local file. Confirm the business key, validity columns and optional boolean current flag. Select **Check history**. Each bar corresponds to a version in the table below it. Open versions extend to the right edge.

## Worked example

In the sample, A has a short February version inside a longer one. Coverage ends March 1 and resumes April 1. B has two current rows with different open markers. C has an inverted window and no current row. D has continuous coverage under the default convention.

## Reading the results

With `[from, to)`, touching windows are adjacent. With `[from, to]`, they overlap. For DATE columns (including text columns whose readable values are dates without times, apart from open ends on the sentinel day such as `9999-12-31 00:00:00`), the day after an inclusive end is adjacent. Rows with invalid or reversed dates do not extend coverage. A gap or overlap marks the later row.

NULL ends, the selected sentinel day and `infinity` count as open. Clear the date to use NULL and `infinity` alone. Mixed markers are checked across the file. Without a flag, open rows count as current. With a flag, check mismatches against the open ends. Current counts apply to whole keys, so review all versions for those keys. NULL key values group together.

PostgreSQL defines `infinity` as later than all other dates and times, and `-infinity` as earlier than all of them ([PostgreSQL documentation, 8.5.1.4](https://www.postgresql.org/docs/current/datatype-datetime.html#DATATYPE-DATETIME-SPECIAL-VALUES)). So an end of `infinity` is open, and a start of `-infinity` means valid since the beginning: its bar starts at the left edge. A version that starts at `infinity` never begins, and one that ends at `-infinity` is over before it starts. Both are **Inverted or empty**. Text columns read the word as DuckDB does: in any case, with spaces around it, and also `inf`. `+infinity` is an invalid date.

The CSV includes the source row number, findings and imported values as text. NULL exports as an empty field. Formula-like text gets a leading apostrophe. The warehouse draft requires review before use. It compares ends with `TIMESTAMP 'infinity'` and `TIMESTAMP '-infinity'`, which PostgreSQL and DuckDB accept. On a warehouse without infinite timestamps, remove those comparisons. It also uses DuckDB's `TRY_CAST` and drops time zone offsets in text, so adapt the casts.

## Gotchas

For inclusive timestamps, select the smallest unit the source records. Seconds allow a version ending at 23:59:59 to meet the next version at midnight. Select milliseconds or microseconds for finer histories so shorter gaps remain visible. The precision setting never changes overlap detection or half-open windows.

## FAQ

**Does a mix of open markers mean a broken key?** No. The file warning tells you which of NULL, the sentinel day and `infinity` occur. Only row or key problems contribute to the counts and download.

**Why did my check fail?** For HISTORY_CHECK, verify that the key, validity and flag columns are distinct and the sentinel date is valid.
