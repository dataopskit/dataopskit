## How to use

1. Drop a Parquet, CSV or JSON file anywhere on this page, or click **Choose a file**. To see how it works first, click **Try a sample** (CSV) or **Try a Parquet sample**.
2. The first time, wait while the page downloads its local query engine (about 6 MB, with a progress bar) and starts it. DuckDB runs in your browser and is locked down before it reads anything: it can't reach the network or load other extensions.
3. Read the **File** card: for CSV the delimiter, quote and byte order mark; for JSON the shape; for Parquet the row groups, compression per group, the writer and the file's key/value metadata.
4. Check the **Schema** and the **First records**. For a CSV file, each column's type is a list: if a guess is wrong, pick another type (or `VARCHAR`) and the file is read again with it. Then open **Profile**, **DDL** or **SQL** on the same file without dropping it again: they all use the type you chose.
5. To save the file in another format, click **CSV**, **JSON**, **NDJSON** or **Parquet** above the records. The download holds every record, not only the ones shown. **Copy as Markdown** copies up to 20 of the records shown, as a table for a ticket or a pull request. To choose the CSV delimiter, leave out the header or change the Parquet compression, use the **Convert** tab, which is also the [CSV, JSON and Parquet Converter](/tools/csv-json-parquet-converter/).

## Examples

**A semicolon CSV with mixed values.** In `code;qty` with the rows `1;2` and `x;4`, the viewer detects the semicolon from the header. `qty` is `BIGINT` because every value is a whole number. `code` is `VARCHAR` because `x` is not.

**IDs with leading zeros.** A column of `001`, `002` stays `VARCHAR`, so the zeros are kept. Only canonical integers become `BIGINT`: no leading zeros, no `+`, and within the signed 64-bit range.

**Money, dates and timestamps in a CSV.** In the sample, `amount` (`129.90`, `15.00`, `2450.00`) becomes `DECIMAL(6,2)`: six digits, two after the point, taken from the data. `ordered_at` (`2026-11-02T09:15:00Z`) becomes `TIMESTAMPTZ`. A column of `2026-11-02` is `DATE`, `2026-11-02 09:15:00` is `TIMESTAMP`, `1e5` makes a column `DOUBLE`, and `true`/`false` in any case is `BOOLEAN`. Offsets become UTC: `10:15:00+01:00` shows as `09:15:00Z`.

**When a column stays text.** One value that doesn't fit keeps the whole column `VARCHAR`, with every value as written: `2026-02-30` among dates, `007.50` or `-0.0` among decimals, `yes`/`no`, a mix of `…T09:15:00` and `…T09:15:00Z`, or a decimal with more than 38 digits. For a CSV, the viewer never picks a type that would round a value as written. JSON is different: see the next example.

**Long numbers in JSON.** A column of whole numbers stays exact: `BIGINT` in the 64-bit range, `HUGEINT` up to 38 digits, then `VARCHAR`. So `10000000000000000003` keeps every digit. One value with a fraction or exponent makes the column `DOUBLE`, and DuckDB rounds any number there that `DOUBLE` can't hold: `1234567890123456.78` is read as 1234567890123456.8, and `9007199254740993` beside `1.25` as 9007199254740992. A `PRECISION_LOSS` warning names each column this happened to. To keep every digit, write those values in quotes in the JSON file.

**Numbers and text inside a list or object.** Only text is in quotes: `{"n":1}` holds a number and `{"n":"1"}` holds text. Large whole numbers there keep every digit too.

**A Parquet file from Arrow.** The viewer shows the declared types (`DECIMAL(10,2)`, `TIMESTAMPTZ`, `LIST<VARCHAR>`), the row-group sizes and one codec such as `zstd` when every column chunk uses it. The big integer `9007199254740993` is shown exactly. It never passes through a JavaScript number.

**CSV to Parquet.** Open a CSV and click **Parquet**: DuckDB writes the file in this tab with the column types shown in the Schema, inferred or picked by you, so `9007199254740993` stays a `BIGINT` and `amount` a `DECIMAL(6,2)`. A Parquet file saved as CSV keeps `DECIMAL(10,2)` values as written, such as `12.50`.

## Gotchas

- **NULL is not the text "NULL".** An unquoted empty CSV field is SQL NULL, shown as a boxed *NULL*. A quoted empty field `""` is empty text, shown as a boxed *empty*. The words `NULL` and `NA` stay text.
- **A wide file shows fewer records.** The preview draws at most 10,000 values, so a file with more than 100 columns shows fewer than 100 records and says so: 16 records for 600 columns, 10 for 1,000. Drawing 100 records of 600 columns stopped the page as they appeared and slowed every theme change after. The other tabs and the downloads still use every record.
- **Every record must be as wide as the header.** A short or long record stops the import with `RAGGED_ROW` and the record number, rather than guessing.
- **The first row is always read as the header.** If the file has none, its first record becomes the column names and is missing from the records. A `DATA_IN_HEADER` warning says so when the first row looks like data, such as `1,Ana,10.5`. Names such as `2024` and `2025` don't trigger it. The fix is to add a row of column names to the file.
- **Pipes are not a delimiter here.** A file with the header `id|name` opens as one column, with a `PIPE_SEPARATED` warning. The [CSV File Load Doctor](/tools/csv-file-load-doctor/) reads pipes and can save the file with commas.
- **A header with as many commas as semicolons is ambiguous.** Pick the delimiter from the list.
- **CSV types are inferred from every record, not a sample.** A wrong guess is one change in the Schema list away; the change applies to every tab and is listed as `TYPE_OVERRIDE`. Choosing a new file or delimiter starts from the inferred types again.
- **`DECIMAL(p,s)` is as tight as the data.** The DDL tab copies it, so widen it there if new data can be bigger. In a CSV, `DOUBLE` is only chosen for numbers with an exponent, and only if every value has at most 15 significant digits; a column with longer numbers, or with whole numbers written without an exponent above 9007199254740992 (2^53), stays text.
- **`DOUBLE` is approximate.** It keeps 15 significant digits, not the exact decimal. The preview shows `123456789012345e4` as 1234567890123450000, but it's stored as 1234567890123450112, and `CAST(x AS HUGEINT)` in the SQL tab shows that. A CSV column of whole numbers is never `DOUBLE`: it is `BIGINT` up to 9223372036854775807 (2^63 − 1) and text beyond that. If every digit of a CSV column matters, pick `VARCHAR` in the Preview. For JSON, see **Long numbers in JSON** above.
- **Line endings:** LF, CRLF or CR all work, but one file can't mix them.
- **Downloads** are written by DuckDB, so they follow its formats. See the SQL page's guide for details: NULL against `""` in CSV, exact numbers in JSON, `HUGEINT` in Parquet, and the 1,000,000-row cap. A `TIMESTAMPTZ` is written in UTC as DuckDB prints it, `2026-11-02 09:15:00+00`, rather than the `…Z` form the Preview shows: the same instant. A file whose floating-point columns hold `NaN` or `Infinity` downloads as CSV or Parquet only: JSON has no form for those values, so JSON and NDJSON are refused with a message naming the column.
- **No spreadsheet formula escaping.** A cell that starts with `=`, `+`, `-` or `@` is saved as it is, because changing it would change your data. Open untrusted CSVs in a spreadsheet with care.

## FAQ

**Is my file uploaded?** No. The file is read in this browser tab and registered with the local engine under a generated name such as `/user/f1.csv`. Your file name never reaches a path or SQL. Check DevTools → Network: only the site's own files load.

**Is a download uploaded?** No. DuckDB writes the file into memory inside this tab, under its locked `/user/` folder, and the browser saves those bytes from a `blob:` link. No request is made.

**How large a file can I open?** Parquet up to 512 MiB, as long as its data takes at most 448 MiB uncompressed; CSV up to 256 MiB; JSON or NDJSON up to 256 MiB. Larger files are refused before they are read. The engine holds every record in this tab's memory, so these limits leave room on an ordinary laptop: near the limits, Chrome and Firefox used up to about 1.3 GB more memory, and WebKit (Safari's engine) up to about 2.7 GB more. From 100 MiB, the status line says the file is large before it is read. If the browser runs out of memory anyway, you get a `MEMORY_LIMIT` message and the page keeps working.

**Why can a Parquet file open when the same data as CSV can't?** Parquet is read in place: only its first and last bytes are checked before the engine starts, and the engine reads the rest straight from your file. A CSV or JSON file is checked in full first, which needs the whole text in memory at once. Converting a large CSV to Parquet (the **Parquet** download does it) makes it cheaper to open again.

**Does it work offline?** Yes, once you have clicked **Make available offline** in the header and it says **Ready**.
