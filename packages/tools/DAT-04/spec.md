# DAT-04 · CSV, JSON and Parquet converter

Save a local file as CSV, JSON, NDJSON or Parquet. It is the **Convert** tab of Data Studio, so it uses the [DAT-03](../DAT-03/spec.md) import, its type picker and its export path (`exportInput`). The engine writes the file inside the lockdown and the browser saves it from a `blob:` link.

**Relation to the viewer.** The viewer's download buttons save every record with the defaults. This page is for the conversion itself: it offers the output options, shows the types before the file is written and says what changes. One page covers every pair of formats.

**Options.** Each comes from a closed list that `packages/engines` maps to fixed SQL.

| Format | Option | Values | Default |
|---|---|---|---|
| CSV | Delimiter | comma, semicolon, tab, pipe | comma |
| CSV | Header row | on, off | on |
| Parquet | Compression | Snappy, Zstandard, Gzip, none | Snappy |
| JSON, NDJSON | none | | |

A CSV or JSON source starts at Parquet, and a Parquet source starts at CSV. Once the user picks a format it stays for later files. A tab-separated file is saved as `.tsv`.

**What changes.** Before the download, list only the changes that apply to the file's columns and the chosen format. `logic.test.ts` checks the wording against what the pinned DuckDB writes. Columns whose numbers were rounded when a JSON file was read (DAT-03's PRECISION_LOSS) come first, for every format: it is the only listed change that alters a value. Nested values in CSV use DuckDB's text form (`[1, 2]`, `{'a': 1}`), which is not JSON. Decimals between -1 and 1 are written with their zero (`0.25`, also inside nested values), where DuckDB alone writes `.25`, which DAT-03 reads as text; so a CSV or TSV written here opens again with the same DECIMAL types. `logic.test.ts` checks the round trip.

**Refusals.** Over 1,000,000 rows: `EXPORT_LIMIT`. `NaN` or `Infinity` in JSON or NDJSON: `JSON_NONFINITE`. A `HUGEINT` that Parquet can't hold exactly: refused, as in the viewer. Nothing is saved in any of these cases.

**Limits.** “Converts one file at a time, up to 1,000,000 rows. A longer file is refused rather than cut short: filter it in SQL Studio first. Reads and writes CSV, JSON, NDJSON and Parquet. Excel (.xlsx) and Avro files are not supported. A CSV source must be UTF-8 with a header row, separated by commas, semicolons or tabs. CSV files can also be written with pipes, but not read back here. The file tools open Parquet files up to 512 MiB holding up to 448 MiB of data uncompressed, CSV files up to 256 MiB, and JSON or NDJSON files up to 256 MiB. A larger file is refused before it is read, rather than risk running the tab out of memory.”

Excel is tracked in [#108](https://github.com/dataopskit/dataopskit/issues/108).
