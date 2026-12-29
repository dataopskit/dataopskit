# DAT-07 · Data Diff and Reconciliation

Compare two local datasets (CSV, Parquet or JSON), for example before and after a warehouse migration or a dbt refactor. The tool compares schemas first, then rows by one or more key columns, with a NULL rule and an optional numeric tolerance. Issue #113.

Page: `/tools/data-diff/`. Category `data`. `shareInput: "never"`, `network: "assets-only"`.

## Design: a page of its own, not a Data Studio panel

Data Studio (`packages/tools/DAT-03/studio.tsx`) is built around one file: one drop zone, one `importFile` into the relation `input` (a view over `__dok_rows`), and five panels that all read `input`. A diff needs two files. Making the Studio hold two datasets would touch every panel and its tests. DAT-07 is therefore a standalone page that reuses DAT-03's import, not a sixth panel.

What it reuses from DAT-03, unchanged:

- `prepareImport`: the per-format size limits (#57), the format check, the CSV/JSON pre-scan in a worker (`scan-client.ts`, #89), and typed CSV inference (#55, #92).
- `importFile`: registering the File without reading it into the page, the explicit `read_csv` / `read_json` / `read_parquet` source, the Parquet uncompressed-size gate from the footer, and the row-count check against the scan.
- `exportChecked` and `cappedSelect` (`export.ts`, #58): every download is written by DuckDB inside the locked engine, capped at 1,000,000 rows (refused, never cut short), and JSON/NDJSON refuse NaN and Infinity.
- The page pieces from `studio.tsx`: `DiagnosticList`, `ValueText`, `ResultTable`, `DownloadBar` and `saveFile`.

### Shared change to DAT-03 (its own commit, AGENTS rule 7)

Backward compatible; Data Studio doesn't pass the new option and sees no change.

- `ImportOptions.relation`: import under another relation name, a lower-case word (`/^[a-z][a-z0-9_]{0,30}$/`). The records go to `__dok_rows_<name>` and the view is `<name>`. Without it, the import is exactly as before (`__dok_rows`, `input`), and `ImportedTable.relation` stays absent.
- `relationName`, `relationSql` and `rowsSql` give a table's relation. `releaseTable`, `ensureInput`, `previewRows` and `export.ts`'s `inputSelect` follow it. `importFile`'s cleanup after a failure now drops the relation it was importing, not always `input`.
- `ImportedTable.dataBytes`: what the engine holds the records from. That is the file size for CSV and JSON, and the data uncompressed for Parquet.
- `package.json` exports `./scan` and `./scan-client`.

## Flow

1. **Choose two files**, left (before) and right (after). Each runs `prepareSide`: the combined limit by file size, then DAT-03's `prepareImport` with the scan worker. Then `importSide`: `importFile` with `relation: "left"` or `"right"`. A Parquet file may hold at most what the combined limit leaves, checked from its footer before any record is read.
2. **Schema comparison** (`compareSchemas`). Columns are matched by name, exactly, then case-insensitively, as DuckDB resolves names. The result lists the columns only on the left (removed), only on the right (added), and on both sides with different types (type changed).
3. **Options.** The key columns are chosen from the columns both files have. The suggested key is the first column named like `id`, `*_id`, `key` or `*_key`, else the first common column. Then the NULL rule, and the tolerances.
4. **Compare** (`runDiff`): `checkOptions`, then duplicate keys, then one summary query and three bounded previews. With more than 20 shared columns the key picker filters names and pages through 20 at a time, keeping selected keys visible.

The page keeps file contents and options out of the URL. Only the exact opening fragment `#sample` starts the bundled example (#104). **Try a sample** loads both sample files and compares them at once (#126).

## Comparison rules

### Optional measure reconciliation (#69)

The page aggregates each file independently before the row comparison. A measure must be numeric in both files. A grouping column is optional and follows the key type matching rules except that mixed exact numeric groups match by numeric value. Different numeric types involving floating point keep text matching and show GROUPED_AS_TEXT above the group totals. This warning is independent of the precision of the measure. A failed aggregate reports a diagnostic without preventing the row comparison. NULL group values share a group regardless of the row comparison's NULL setting. The overall total and a NULL group remain distinct.

Integer sums use HUGEINT, decimals use DECIMAL at the larger scale, and only floating-point measures use DOUBLE. Sums and right-minus-left differences leave DuckDB as text. Empty files and absent groups count as zero in a difference. An existing group with only NULL measures has no sum and an unknown difference. The preview sorts by absolute difference, with unknown differences last. Overall totals use all rows independently of the preview limit and row tolerances.

### Keys

- One to 8 key columns, each in both files. A key that only one file has is refused with `KEY_MISSING`, which says which file has it.
- **Duplicate keys are refused** (`DUPLICATE_KEYS`) before the join. The message gives, for each side, the number of repeated key values and the records holding them, plus up to 5 examples in file order (`"2" ×2; "4" ×3`). A join on a repeated key would multiply rows, and that never happens silently. The message and the page point to DAT-18, Join Checker, which analyses repeated keys (#11).
- The join is one `FULL OUTER JOIN` with one equality per key: `IS NOT DISTINCT FROM` when NULL matches NULL, `=` when it doesn't. Each side of each equality reads only its own table, so DuckDB plans a hash join. A test checks `EXPLAIN` for `HASH_JOIN` and no nested-loop or cross product.
- Keys of different types match as HUGEINT when both are integers, otherwise as text, with a `KEY_TYPE_MISMATCH` warning (shared with DAT-18): BIGINT `1` against DECIMAL `1.00` doesn't match, so the warning says why every row may show as removed and added (#5). Two integer or DECIMAL types with the same scale, such as DECIMAL(2,2) and DECIMAL(3,2), or BIGINT and DECIMAL(10,0), get no warning: each number has one text at a given scale, so their text matches exactly when their values do.
- As text, a decimal between -1 and 1 keeps its zero: DECIMAL(2,2) `0.25` is `0.25`, though DuckDB's own cast writes `.25` (`textSql` in `@dataopskit/engines/decimal-text`, exact, never through DOUBLE). Text columns keep the text as written. The same holds for keys in the `DUPLICATE_KEYS` examples and for measure group labels.

### NULLs

- **NULL matches NULL** (the default): in keys, two NULL keys match; in values, NULL against NULL is the same. Duplicate detection counts NULL keys as one value.
- **NULL never matches** (SQL `=`): a NULL key matches nothing, so its row counts as removed or added (warning `NULL_KEYS` with the counts). A NULL value against anything, NULL included, counts as a difference. Duplicate detection ignores keys holding a NULL, because they can't multiply rows.
- The rule applies to top-level NULLs. Nested values (LIST, STRUCT, MAP) are compared whole with `IS NOT DISTINCT FROM`.

### Values

For each column on both sides, other than the keys:

| Types | Compared |
|---|---|
| The same type | as stored (`IS NOT DISTINCT FROM`) |
| Integer or DECIMAL on both sides, different types | exactly, as `DECIMAL(38, s)` with `s` the larger scale. A value too large for that can't equal one that fits, and two integers that don't fit are compared as text, which is exact for integers. |
| FLOAT or DOUBLE against another number | as DOUBLE (`COMPARED_AS_DOUBLE` note). If that rounds a BIGINT, HUGEINT or DECIMAL value, the note is a warning with the number of values and the side: BIGINT 9007199254740993 then equals DOUBLE 9007199254740992, and neither file was rounded on import. |
| Anything else | as text, `CAST(… AS VARCHAR)` with decimals between -1 and 1 written `0.25` (`COMPARED_AS_TEXT` warning). Text is compared as written, so DECIMAL `0.25` equals the text `0.25` but not `.25` |

DuckDB treats NaN as equal to NaN.

### Tolerance

Tolerances apply to columns that are numeric on both sides, and only when both values are present and finite. Two values match when they're equal, or within **either** tolerance:

- **Absolute** `|l − r| ≤ a`. Entered as decimal text, never parsed as a JS number: at most 20 digits before the point and 18 after. For integer and DECIMAL columns it is exact DECIMAL arithmetic (`TRY(abs(CAST(l AS DECIMAL(38, s)) − CAST(r AS DECIMAL(38, s)))) ≤ a`), with `s` the columns' larger scale and `a` at its own scale. A difference too large for DECIMAL(38, s), or for the tolerance's scale, is larger than any tolerance, so it counts as outside. The tolerance's decimal places never change how equality is checked, so adding a tolerance never makes equal values differ: `12345678901234567890123.5` still equals `12345678901234567890123.50` with a tolerance of `0.000000000000000001`. For FLOAT and DOUBLE it is computed in DOUBLE.
- **Relative** `|l − r| ≤ r × max(|l|, |r|)`, computed in DOUBLE, so about 15 significant digits.

Tests pin the boundary (a difference equal to the tolerance is within) and a 17-digit DECIMAL difference, where DOUBLE would be wrong.

## Output

- **Summary**: left and right record counts. Then: **removed** (rows only on the left), **added** (only on the right), **changed** (matched, with at least one differing column), **unchanged** (matched, no difference), and per compared column the matched rows where it differs. The summary query computes one difference flag per column and uses `countif` on those flags for both the row and column counts. This avoids allocating a separate aggregate filter for every column on wide files.
- **Previews**: the first 50 changed rows in the left file's order. These show keys first, then columns that differ somewhere, with `left → right` in the cells that differ. Then the first 50 removed rows (left order) and the first 50 added rows (right order). Each preview projects at most 32 columns including keys. Row selection and counts still use all columns. When columns are omitted the page shows how many are visible and where to get the rest. Values come from the engine as it returns them, so BIGINT, HUGEINT and DECIMAL arrive as exact decimal strings (D-016). The page renders them with React text only. Each preview carries its columns' types (`types`, and `beforeTypes` for the left values of changed rows, since a column's type can differ by side), so a LIST, STRUCT or MAP is written as on the Viewer (#133, #146): numbers unquoted with every digit (`{"n":1}`), and only text in quotes. The downloads are written by DuckDB, which keeps nested numbers as numbers.
- **Downloads** (CSV, JSON, NDJSON, Parquet) hold every differing row, not just the preview:
  - `diff_status` (`removed`, `added`, `changed`);
  - the keys;
  - `changed_columns` (comma-separated names);
  - each compared column as `<name> (left)` and `<name> (right)`;
  - each one-sided column once.

  Values keep their types. Removed and changed rows come in left-file order, then the added rows. Output names are de-duplicated as DuckDB compares them (case-insensitively). File name: `<left file>-diff.<ext>`.

Every name in SQL goes through `quoteIdent`, and every literal through `sqlString`. Query results use generated aliases (`k0`, `a0`, `c0`), so a column name never becomes SQL.

## Memory

Both tables and the join's hash table share DuckDB's 1 GB `memory_limit`. Two files each at their own limit don't fit, so the pair has a combined limit, `DIFF_COMBINED_LIMIT` = **256 MiB**. CSV and JSON count by file size, Parquet by its data uncompressed.

Measured with the same pinned DuckDB (1.4.3, duckdb-wasm 1.32.0) and lockdown in Node. Two order-like CSVs of 8 columns (BIGINT key, text, DECIMAL, DATE), the right one with about 5% of rows changed, 2% removed and 2% added; absolute tolerance on; then a full CSV download:

| Each file | Together | Tables in memory | Import | Compare | Download | Result |
|---|---|---|---|---|---|---|
| 64 MiB | 128 MiB | 175 MB | 1.5 s | 0.4 s | 0.2 s | ok |
| 128 MiB | 256 MiB | 344 MB | 3.1 s | 0.8 s | 0.4 s | ok |
| 160 MiB | 320 MiB | 428 MB | 3.7 s | 1.0 s | 0.5 s | ok |
| 192 MiB | 384 MiB | 511 MB | 5.3 s | 1.1 s | 0.6 s | ok |
| 224 MiB | 448 MiB | 598 MB | 5.2 s | n/a | n/a | out of memory while comparing (889.9 of 953.6 MiB used) |

In memory, the tables take about 1.33× the CSV bytes. 256 MiB is two-thirds of the largest pair that compared, which leaves room for wider rows and text-heavy files. Checked in Chrome at the limit (wrangler dev, the built page): two 127 MiB CSVs of the same shape loaded in 4.1 s and compared in 0.8 s (60,070 changed, 30,034 removed, 30,021 added, 1,411,645 unchanged). The browser's processes grew by about 1.2 GB at peak. The per-file limits stay as they are, and the browser's own memory for the CSV/JSON scan is the same as in Data Studio (#57).

## Diagnostics

| Code | Level | When |
|---|---|---|
| `FILE_LIMIT` | error | A file over its own limit (DAT-03), or the pair over the combined limit |
| DAT-03's import codes | error / warning / info | `INVALID_FORMAT`, `RAGGED_ROW`, `HEADER_RENAMED`, `EMPTY_TABLE`, `PRECISION_LOSS`, … with `Left file:` / `Right file:` and `path` set |
| `NO_KEY` | error | No key, more than 8, or one chosen twice |
| `KEY_MISSING` | error | A key column not in both files |
| `BAD_TOLERANCE` | error | A tolerance that isn't a non-negative decimal |
| `DUPLICATE_KEYS` | error | A key value repeated on either side |
| `NULL_KEYS` | warning | NULL never matches, and some keys hold a NULL |
| `KEY_TYPE_MISMATCH` | warning | A key with different types on the two sides, matched as text, unless both are integer or DECIMAL types with the same scale |
| `COMPARED_AS_TEXT` | warning | A column with different types compared as text |
| `COMPARED_AS_DOUBLE` | info, or warning when it rounds a value | A FLOAT/DOUBLE column compared with a different numeric type |
| `JSON_NONFINITE`, `EXPORT_LIMIT` | error | Downloads, as in Data Studio |

## Sample and fixtures

- `samples/orders_before.csv` and `samples/orders_after.csv`: synthetic orders keyed by `order_id` past 2^53. Against the left file, the right one has:
  - a new `currency` column;
  - one removed row and two added rows;
  - a status and ship-date change, where the ship date goes from NULL to a value;
  - a 0.01 amount change, which disappears with an absolute tolerance of 0.01;
  - a NULL → 0.00 discount;
  - a row with NULLs on both sides, unchanged unless NULLs are distinct.
- `fixtures/`: duplicate keys; a schema mismatch (added, removed and BIGINT → VARCHAR columns); an empty file and a header-only file; BIGINT values at the type's limits and past 2^53; DECIMALs inside, at and outside a tolerance, including a 17-digit value; and a key column missing on one side.

## Limits

- Compares two files by up to 8 key columns. Keys must be unique on each side: a repeated key stops the row comparison to avoid multiplying rows.
- Measure totals include all records, even for repeated keys. Up to 50 groups are shown by absolute change. Floating-point measures use approximate DOUBLE arithmetic. Downloads include row differences only.
- Each file has a size limit (Parquet up to 512 MiB, CSV and JSON up to 256 MiB), and the two together may hold up to 256 MiB of data: CSV and JSON by file size, Parquet by its data uncompressed. Both files and the comparison share the engine's 1 GB of memory, so a larger pair is refused before it is compared.
- Each preview shows up to 50 rows and 32 columns, with keys first. Downloads hold every differing row as CSV, JSON, NDJSON or Parquet, up to 1,000,000 rows; JSON and NDJSON refuse NaN and Infinity.
- Absolute tolerance is exact for integer and DECIMAL columns; relative tolerance, and any FLOAT or DOUBLE column, is compared as DOUBLE. Columns whose types differ are compared as numbers when both are numeric, otherwise as text. Nested values are compared whole.

## Not in this release

- Matching rows without a key (positional or fuzzy matching), and comparing more than two files.
- Column mapping between different names (rename detection).
- Reading only part of a file. Compare a sample or a partition when the pair is over the combined limit.
