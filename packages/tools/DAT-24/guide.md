## How to use

1. Open a local file, or select **Try a sample**.
2. Confirm the business key, the validity columns and the optional boolean current flag.
3. Select **Check history**.
4. Review each affected key. Each bar corresponds to a version in the table below it, and open versions extend to the right edge.

## Worked examples

**Default half-open windows (`[from, to)`).** Select **Try a sample** to check the built-in history: the report shows `5 flagged rows · 3 of 4 keys affected` and a mixed-markers warning for `NULL` and `9999-12-31`. Key `A` has a short February version inside a longer one (`Overlap`) and a break from March 1 to April 1 (`Gap`). Key `B` has two open current rows with different open markers (`Multiple current`, plus `Overlap` on row 5). Key `C` has an inverted window and no current row (`Inverted or empty`, `No current`). Key `D` has continuous coverage and no issues.

**Inclusive windows (`[from, to]`).** In the same sample, change **Window convention** to `[from, to]` and select **Check history**. The report changes to `7 flagged rows · 4 of 4 keys affected` (`Overlap: 4 rows`): key `D`'s touching dates (`2025-01-01` to `2025-02-01`, `2025-02-01` to `2025-03-01` and `2025-03-01` open) now overlap on `2025-02-01` and `2025-03-01`, flagging rows 8 and 9. With `[from, to]`, consecutive dates such as `2025-01-31` and `2025-02-01` are adjacent instead.

## Reading the results

With `[from, to)`, touching windows are adjacent. With `[from, to]`, they overlap. For DATE columns (including text columns whose readable values are dates without times, apart from open ends on the sentinel day such as `9999-12-31 00:00:00`), the day after an inclusive end is adjacent. Rows with invalid or reversed dates do not extend coverage. A gap or overlap marks the later row.

NULL ends, the selected sentinel day and `infinity` count as open. Clear the date to use NULL and `infinity` alone. Mixed markers are checked across the file. Without a flag, open rows count as current. With a flag, check mismatches against the open ends. Current counts apply to whole keys, so review all versions for those keys. NULL key values group together.

PostgreSQL defines `infinity` as later than all other dates and times, and `-infinity` as earlier than all of them ([PostgreSQL documentation, 8.5.1.4](https://www.postgresql.org/docs/current/datatype-datetime.html#DATATYPE-DATETIME-SPECIAL-VALUES)). So an end of `infinity` is open, and a start of `-infinity` means valid since the beginning: its bar starts at the left edge. A version that starts at `infinity` never begins, and one that ends at `-infinity` is over before it starts. Both are **Inverted or empty**. Text columns read these words as DuckDB does: `infinity` in any case, with or without spaces around it, and `inf` with no space after it. `+infinity` is an invalid date.

The CSV includes the source row number, findings and imported values as text. NULL exports as an empty field. Formula-like text gets a leading apostrophe. The warehouse draft requires review before use. It compares ends with `TIMESTAMP 'infinity'` and `TIMESTAMP '-infinity'`, which PostgreSQL and DuckDB accept. On a warehouse without infinite timestamps, remove those comparisons. It also uses DuckDB's `TRY_CAST`, so adapt the casts and time zones for your warehouse.

## Gotchas

For inclusive timestamps, select the smallest unit the source records. Seconds allow a version ending at 23:59:59 to meet the next version at midnight. Select milliseconds or microseconds for finer histories so shorter gaps remain visible. The precision setting never changes overlap detection or half-open windows. It isn't used for columns that hold only dates: those count in days.

## FAQ

**Does a mix of open markers mean a broken key?** No. The file warning tells you which of NULL, the sentinel day and `infinity` occur. Only row or key problems contribute to the counts and download.

**Why did my check fail?** For HISTORY_CHECK, verify that the key, validity and flag columns are distinct and the sentinel date is valid.
