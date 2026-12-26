## How to use

Open a local file. Confirm the business key, validity columns and optional boolean current flag. Select **Check history**. Each bar corresponds to a version in the table below it. Open versions extend to the right edge.

## Worked examples

**Default half-open windows (`[from, to)`).** Select **Try a sample** to check the built-in history: the report shows `5 flagged rows · 3 of 4 keys affected` and a mixed-markers warning for `NULL` and `9999-12-31`. Key `A` has a short February version inside a longer one (`Overlap`) and a break from March 1 to April 1 (`Gap`). Key `B` has two open current rows with different open markers (`Multiple current`, plus `Overlap` on row 5). Key `C` has an inverted window and no current row (`Inverted or empty`, `No current`). Key `D` has continuous coverage and no issues.

**Inclusive windows (`[from, to]`).** In the same sample, change **Window convention** to `[from, to]` and select **Check history**. The report changes to `7 flagged rows · 4 of 4 keys affected` (`Overlap: 4 rows`): key `D`'s touching dates (`2025-01-01` to `2025-02-01`, `2025-02-01` to `2025-03-01` and `2025-03-01` open) now overlap on `2025-02-01` and `2025-03-01`, flagging rows 8 and 9. With `[from, to]`, consecutive dates such as `2025-01-31` and `2025-02-01` are adjacent instead.

## Reading the results

With `[from, to)`, touching windows are adjacent. With `[from, to]`, they overlap. For DATE columns (including text columns whose readable values are dates without times), the day after an inclusive end is adjacent. Rows with invalid or reversed dates do not extend coverage. A gap or overlap marks the later row.

NULL ends and the selected sentinel day count as open. Clear the date to use NULL alone. Mixed markers are checked across the file. Without a flag, open rows count as current. With a flag, check mismatches against the open ends. Current counts apply to whole keys, so review all versions for those keys. NULL key values group together.

The CSV includes the source row number, findings and imported values as text. NULL exports as an empty field. Formula-like text gets a leading apostrophe. The warehouse draft requires review before use.

## Gotchas

For inclusive timestamps, select the smallest unit the source records. Seconds allow a version ending at 23:59:59 to meet the next version at midnight. Select milliseconds or microseconds for finer histories so shorter gaps remain visible. The precision setting never changes overlap detection or half-open windows.

## FAQ

**Does a mix of open markers mean a broken key?** No. The file warning tells you both conventions occur. Only row or key problems contribute to the counts and download.

**Why did my check fail?** For HISTORY_CHECK, verify that the key, validity and flag columns are distinct and the sentinel date is valid.
