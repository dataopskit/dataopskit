## How to convert a file

1. Drop a Parquet, CSV or JSON file anywhere on this page, or click **Choose a file**. To see how it works first, click **Try a CSV sample**.
2. Under **Convert to**, pick **CSV**, **JSON**, **NDJSON** or **Parquet**. For CSV, choose the delimiter and whether to write a header row. For Parquet, choose the compression.
3. Look at **Check the column types**. For a CSV file, pick another type if a guess is wrong.
4. Read **What changes**, then click the **Convert and save** button. The new file goes to your downloads folder.

## Worked examples

**CSV to Parquet.** Try the sample `orders.csv`. Its `amount` column is read as `DECIMAL(6,2)` and `ordered_at` as `TIMESTAMPTZ`, and the Parquet file stores those types. Nothing has to guess them again.

**Parquet to CSV.** A `DECIMAL(10,2)` value stays `12.50`. A list becomes text such as `[a, b]`. To keep lists and structs as data, choose JSON or NDJSON.

**CSV to JSON.** The row `7,12.50` under the header `code,price` becomes `{"code":7,"price":12.5}`. If `code` is an identifier, set its type to `VARCHAR` first and you get `{"code":"7","price":12.5}`.

**Change only the delimiter.** Open a semicolon CSV, pick **CSV**, and choose **Comma** as the output delimiter.

## Common gotchas

- **Leading zeros.** A column such as `00501`, `02134` is read as text, so the zeros are kept. If every code in the file happens to have no leading zero, the column is read as a number. Pick `VARCHAR` if it is an identifier.
- **JSON or NDJSON?** JSON is one array holding every record. NDJSON, also called JSON Lines or JSONL, is one object per line, which is easier to stream and append to.
- **Long numbers read from JSON.** Whole numbers keep up to 38 digits, and longer ones become text. In a column with fractions, a number `DOUBLE` can't hold is rounded as the file is read: `1234567890123456.78` becomes `1234567890123456.8`. **What changes** names those columns first. To keep every digit, write the values in quotes in the JSON file.
- **Large numbers written to JSON.** Every digit is written, but JavaScript's `JSON.parse` rounds integers above 9007199254740992 (2^53).
- **NULL and empty text in CSV.** NULL is an empty field and empty text is `""`. Some programs read both as empty.
- **Timestamps with a time zone** are written in UTC. `2026-11-02T10:15:00+01:00` becomes `2026-11-02 09:15:00+00`. The instant is the same, but the original offset is not kept.
- **No spreadsheet formula escaping.** A value that starts with `=`, `+`, `-` or `@` is written as it is. Take care when you open an untrusted CSV in a spreadsheet.
- **Parquet to Parquet** is useful for changing the compression. The source's key/value metadata and row-group sizes are not copied.

## FAQ

**Is my file uploaded?** No. DuckDB reads and writes the file inside this browser tab, and the browser saves the result from memory. Check DevTools → Network: only the site's own files load.

**Can I convert an Excel file?** Not yet. Save the sheet as CSV (UTF-8) first, then open that file here.

**How is this different from the viewer?** The [Parquet, CSV and JSON Viewer](/tools/parquet-csv-json-viewer/) shows what is in a file, and its download buttons save it with the default settings. This page lets you choose the delimiter, header and compression, and shows what will change first. Both write the file the same way.

**Which Parquet compression should I choose?** Keep Snappy if you are unsure. Zstandard and Gzip usually make a smaller file. Check that the system that will read the file supports the one you pick.

**My CSV won't open. What now?** The [CSV File Load Doctor](/tools/csv-file-load-doctor/) shows the encoding, delimiter and broken rows, and can repair them.

**Does it work offline?** Yes, once you have clicked **Make available offline** in the header and it says **Ready**.
