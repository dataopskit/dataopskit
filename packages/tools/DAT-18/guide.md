## How to use

Open the <a href="/tools/join-checker/#sample" target="_blank" rel="noopener noreferrer">built-in example</a> in a new tab to see the result without choosing a file.

1. Click **Choose the left file** and pick the table before `JOIN`, such as orders. Then click **Choose the right file** and pick the table after it, such as customers. Each can be Parquet, CSV or JSON. To see how it works first, click **Try a sample**.
2. Under **Join keys**, pick the **Left column** and the **Right column** it equals: `orders.customer_id = customers.customer_id`. The names don't have to match. For a composite key, click **Add a key column**.
3. Choose how NULL keys match. **NULL never matches (SQL =)** is what an ordinary `JOIN … ON a = b` does. **NULL matches NULL** is `IS NOT DISTINCT FROM`.
4. Click **Check join**. **Local result** first explains how many rows a LEFT JOIN would add. It also shows the cardinality and how many rows `INNER`, `LEFT`, `RIGHT` and `FULL OUTER` joins would return, then each side's keys, repeated matched keys ranked by extra LEFT JOIN rows, the keys with no match and the key hygiene checks.

The join itself never runs. Each file's keys are grouped and counted, and every row count is the sum of left records × right records per key, plus the unmatched records. So a join that would return billions of rows is counted in about the time it takes to group the keys.

## Worked examples

**The sample orders and customers.** Joined on `customer_id`, with NULL never matching:

- **Cardinality N:M.** Orders repeat customers, as expected, but customer `C002` appears twice in customers: an old row from `2026-01-01` and a new one from `2026-09-15`. Each of its 3 orders matches both records, giving 6 rows instead of 3. In **Repeated keys**, C002 adds 3 rows. C001 has 2 orders but only one customer record, so it adds 0.
- **INNER JOIN 9 rows**, **LEFT JOIN 13** (+3 over the 10 orders), **RIGHT JOIN 11** and **FULL OUTER JOIN 15**.
- **Unmatched keys.** On the left, `c003`, `"C004 "`, `C009` and one NULL. On the right, `C004` and `C005`.
- **Key hygiene.** `"C004 "` would match `C004` without its trailing space, and `c003` would match `C003` ignoring case. Only `C009` is truly missing.

**A join too big to run.** Two files of 70,002 rows each, 70,000 of them with `account_id = 1`. Join Checker reports **N:M** and an INNER JOIN of **4,900,000,001 rows** in well under a second. Run as a `SELECT`, that join would need tens of gigabytes. Counts are exact past 2^53, where JavaScript numbers start to round.

**Mixed key types.** Join a BIGINT `id` (`1`, `2`) to a DECIMAL `id` (`1.00`, `2.50`), and a `KEY_TYPE_MISMATCH` note explains that keys of different types are matched as text, so `1` and `1.00` don't match here. Cast both columns to one type in the files, and check again.

## Why did my LEFT JOIN grow?

Each left record already contributes one row, even without a match. Each additional match on the right adds another row. The overall increase covers every key, even when **Repeated keys** shows only the top 10.

A larger result can be intentional, for example when joining orders to items. If you expected one row per order, summing the order amounts could count some twice. Check for a missing key column or decide which version of each record should match. Applying `DISTINCT` can hide the cause and discard legitimate rows.

## Gotchas

- **NULL keys never match with `=`.** In SQL, a comparison with a NULL on either side is NULL, not true, so rows with a NULL key drop out of an INNER JOIN and come back with NULLs in an outer join. `IS NOT DISTINCT FROM` treats two NULLs as equal ([DuckDB comparison operators](https://duckdb.org/docs/stable/sql/expressions/comparison_operators), [PostgreSQL comparison functions](https://www.postgresql.org/docs/current/functions-comparison.html)). Under **NULL matches NULL**, every left NULL pairs with every right NULL, which can fan out as much as any repeated key.
- **Cardinality is about the whole table.** A side counts as "many" when any key that can match repeats on it, whether or not the other side has that key. This is the rule pandas uses for `merge(validate="1:1")`, which checks that keys are unique in both datasets ([pandas `DataFrame.merge`](https://pandas.pydata.org/docs/reference/api/pandas.DataFrame.merge.html)). The fan-out table shows which repeats actually add rows.
- **Your database may compare text differently.** Join Checker compares text exactly, as DuckDB does: `C004` and `C004 ` differ, and so do `c003` and `C003`. MySQL's default collation compares text case-insensitively ([MySQL case sensitivity](https://dev.mysql.com/doc/refman/8.4/en/case-sensitivity.html)), so a case-only difference flagged here may match there. Snowflake compares case-sensitively unless a collation says otherwise ([Snowflake collation](https://docs.snowflake.com/en/sql-reference/collation)). How other databases treat trailing spaces depends on the engine and the column type; check yours.
- **Keys of different types are matched as text.** Two integer types (INTEGER and BIGINT) match exactly. Any other pair, such as BIGINT against DECIMAL, or a number against text, is compared as text, so `42` matches `"42"` but not `"042"`. A decimal is written with every decimal place and a zero before the point, so `0.25` in a DECIMAL(2,2) column matches `0.25` in a DECIMAL(3,2) column and the text `"0.25"`, but not `".25"`, and `0.50` doesn't match `0.5`. Two number columns with the same number of decimal places match whenever their values do, so they get no note. A database may convert one side instead, so the counts can differ there; the note says which keys this affects.
- **Long numeric keys in JSON can be rounded.** Whole numbers stay exact, up to 38 digits. But if any value in the key column has a fraction, the whole column is read as floating point, and a long ID there loses its last digits. With `9007199254740993` beside `1.25` in one file, and `9007199254740992` beside `1.5` in the other, the two different IDs match. If only one file has a fraction, the same ID in both files may not match. A `PRECISION_LOSS` warning names the column and the file. When every digit matters, write the IDs in quotes in both JSON files.
- **Leading zeros are kept.** A CSV column holding `01001` is read as text, zeros and all, so it won't match the number `1001` in the other file. The leading zeros check lists such keys.
- **Hygiene checks run one at a time.** A key with both a trailing space and different case, like `"c004 "` against `C004`, is listed by neither check.

## FAQ

**Is my data uploaded?**
No. Both files are read by the local engine in this tab. File names, column names and values are never put in the link or saved. Check DevTools → Network: only the site's own files load.

**How can the counts be exact without running the join?**
For each key, a join returns left records × right records. Join Checker groups each file by its key, joins the two groupings (at most one row per key), and adds up the products, plus each side's unmatched records for outer joins. The sums are 128-bit integers, so they don't round.

**Why does Data Diff refuse my keys, but Join Checker accepts them?**
Data Diff compares one record with one record, so a repeated key stops it. Join Checker exists for repeated keys: it shows what a join on them would do.

**Does it work offline?**
Yes, once you have clicked **Make available offline** in the header and it says **Ready**.

**Related tools:** [Data Diff](/tools/data-diff/) compares two files row by row on a unique key. [Column Profiler](/tools/column-profiler/) profiles one file's columns. [SQL Studio](/tools/sql-studio/) runs your own query, including a join, on up to four files.
