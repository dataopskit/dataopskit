## How to use

Open the <a href="/tools/data-diff/#sample" target="_blank" rel="noopener noreferrer">built-in example</a> in a new tab to see the result without choosing a file.

1. Click **Choose the left file** for the older Parquet, CSV or JSON dataset, then **Choose the right file** for the newer one, or click **Try a sample**.
2. Check **Schema** for removed, added or retyped columns, then tick the **Key columns** that identify the same record in both files (such as `order_id`, or `region` plus `id`). With more than 20 shared columns, use **Find key columns** to search by name. Selected keys stay visible as you search. Choose whether **NULL matches NULL**, and optionally set an **Absolute tolerance** or **Relative tolerance** for numbers.
3. Click **Compare**. Review the changed, removed, added and unchanged counts, the key-share strip, the column-drift bar chart, and up to 50 rows each for changed, removed and added records. Each preview shows up to 32 columns, with keys first. A changed row with no visible `left → right` difference changed in a column beyond the preview.
4. To get every differing row and all columns, click **CSV**, **JSON**, **NDJSON** or **Parquet**. Each row has `diff_status`, the keys, `changed_columns`, and each column's left and right values.

## Compare totals by group

Under **Measure reconciliation**, choose a numeric column present in both files and optionally a group such as region. Click **Compare**. Data Diff sums each file independently, even if duplicate keys prevent a row comparison. The change is the right sum minus the left sum. Tolerances apply only to the row comparison.

With the sample, choose **amount**, group by **customer** and compare. The overall change is +142.00. The two added orders account for +42.00 and +99.99, and one existing order changed by +0.01. Check the groups even when the overall change is zero, since increases and decreases can cancel out.

If the group column has different numeric types and either uses floating point, Data Diff matches groups as text. For example, `1` and `1.0` can appear as separate groups even when the overall total is correct. Check the warning above the group table and align the column types before interpreting the changes. Integer and decimal groups still match by exact value.

- **Absent** means the group has no records on that side. It contributes zero to the change.
- **All NULL** means records exist but none has a measure value. The change is unknown.
- A numeric zero means at least one number contributed. Compare non-NULL counts with row counts to spot missing measures.
- The preview shows at most 50 groups. Overall sums include all rows. Downloads contain only row differences.

## Examples

**The sample orders.** Keyed on `order_id`:

- Order …996 is **removed**, and orders …001 and …002 are **added**.
- Three orders **changed**:
  - …994 went from `pending` to `shipped`, and its ship date from NULL to `2026-11-06`;
  - …997's amount went from `2210.45` to `2210.46`;
  - …998's discount went from NULL to `0.00`.
- The new `currency` column shows as an added column. It doesn't make a row changed.
- Set the absolute tolerance to `0.01` and the amount change counts as unchanged. Switch to **NULL never matches** and order …000, which has NULLs on both sides, becomes changed.

**Large keys stay exact.** `9007199254740993` and `9007199254740992` are different keys here, though they round to the same JavaScript number. BIGINT, HUGEINT and DECIMAL values are compared inside DuckDB and shown with every digit. This holds for a JSON column of whole numbers too, up to 38 digits, and for numbers inside a list or object: `{"n":1} → {"n":2}`, where only text is in quotes, as in `{"s":"1"}`. It doesn't hold for a JSON column with fractions: see **Long numbers in JSON can be rounded** below.

**A migration check.** Export the table from both warehouses to Parquet or CSV, and choose the primary key. A clean migration shows 0 changed, 0 removed and 0 added. If a type changed on the way, for example DECIMAL(18,2) to DOUBLE, the schema section says so. The column is then compared as DOUBLE, and an absolute tolerance such as `0.000001` absorbs the rounding.

## Gotchas

- **Keys must be unique.** If a key value appears twice in either file, only the row comparison stops: a join would pair every copy with every match and multiply rows. The message shows the repeated keys. Add a key column, or remove the duplicates first. To see what a join on those keys would do, use [Join Checker](/tools/join-checker/).
- **NULL rules apply to keys too.** With **NULL never matches**, a record whose key holds a NULL can't match anything. It shows as removed on the left and added on the right.
- **Different types are compared carefully.** Integer against DECIMAL is exact. FLOAT or DOUBLE against any number is compared as DOUBLE. Text against a number, or a date against a timestamp, is compared as text, so `2026-11-02` and `2026-11-02 00:00:00` differ. A number compared as text is written with every decimal place and a zero before the point, such as `0.25` or `1.50`: it matches text written that way, but not `.25` or `1.5`. The result lists the columns compared this way.
- **Long numbers in JSON can be rounded.** A JSON column with any fraction is read as DOUBLE, so `9007199254740993` beside `1.25` becomes 9007199254740992, and two different values can count as the same. A `PRECISION_LOSS` warning names the column and the file. If only the comparison rounds, because one file has BIGINT and the other DOUBLE, the `COMPARED_AS_DOUBLE` warning counts the values. To compare every digit, export those columns as text or use CSV or Parquet for both files.
- **CSV DECIMAL precision follows the data.** A CSV column holding up to `999.99` is read as DECIMAL(5,2), and one holding `1000.00` as DECIMAL(6,2). The schema section lists that as a type change; the values are still compared exactly.
- **CSV and spreadsheets.** A column name or value that starts with `=`, `+`, `-` or `@` is saved as it is, because changing it would change your data. A spreadsheet can run it as a formula, so import a CSV you don't trust as text.
- **Relative tolerance is approximate.** It is computed in DOUBLE, to about 15 significant digits. The absolute tolerance is exact for integer and DECIMAL columns. Tolerances apply only to finite values. NaN still matches NaN, and infinities match only when their signs agree.
- **Two large files share one engine.** Together they may hold up to 256 MiB of data, counting Parquet by its data uncompressed. A larger pair is refused before it is compared; compare a sample or one partition.

## FAQ

**Is my data uploaded?** No. Both files are read and compared by the local engine in this tab. File names, column names and values are never put in the link or saved. Check DevTools → Network: only the site's own files load.

**Why are columns matched by name, not position?** Exports often reorder columns. Names that differ only in case, like `ID` and `id`, are matched, because SQL engines treat them as one column.

**Can I compare without a key?** You can compare measure totals without a unique key. A row comparison still needs a unique key to distinguish changed records from removed and added records.

**Does it work offline?** Yes, once you have clicked **Make available offline** in the header and it says **Ready**.

**Related tools:** [Parquet, CSV and JSON Viewer](/tools/parquet-csv-json-viewer/) shows a file's schema and rows. [Column Profiler](/tools/column-profiler/) profiles one file. [SQL Studio](/tools/sql-studio/) queries up to four files with SQL.
