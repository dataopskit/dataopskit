## How to use

Drop a file on the picker or use Choose a file. File contents stay out of share links even after editing. Clear the document to start with new text.

1. Paste JSON or open a UTF-8 file. A top-level array is a list of records. NDJSON has one record per nonblank line.
2. Choose how to handle nested arrays and how to join key names. Depth 1 opens the record and keeps nested values as JSON.
3. Select **Flatten**. The result starts with the table size, such as 3 rows × 3 columns. A table over the limits stops before it is built and gives its size: keep arrays as JSON, index them into columns or lower the maximum depth.
4. Review the first rows, then copy or download the full CSV.

## Worked examples

The sample has two orders. Order 101 has two items and order 102 has one. Explode produces three rows with columns `order`, `buyer.name` and `items.sku`. Index produces two rows with separate `items.0.sku` and `items.1.sku` columns.

For `{"a.b":1,"a":{"b":2}}`, a dot gives both values the same name. Suffix makes `a.b` and `a.b_2`. A slash gives `a.b` and `a/b`.

## Gotchas

- Exploding two sibling arrays of sizes 2 and 3 creates six combinations. An order total would repeat six times. Empty nested arrays and objects stay as JSON so the parent row survives. If one record has an empty `items` array and another has objects with `sku`, you get both `items` (for `[]`) and `items.sku`.
- Keep first chooses one path for the whole table. Later conflicting paths are dropped even on records where the first path is missing. Use suffix to keep both.
- Columns follow the order of the document, also for names such as `2025` and `2024`. A name repeated in one object keeps its last value, and a warning gives its path and line.
- Strings appear in quotes in the preview. A dash means the path is missing. CSV cannot preserve those distinctions.

## FAQ

**Can I use JSON Lines?**
Yes. Open a JSONL or NDJSON file or paste the lines. Different records can contribute different columns.

**Which JSON tool should I use?**
Use [JSON Formatter](/tools/json-formatter/) to check syntax or indent one document, [Parquet, CSV and JSON Viewer](/tools/parquet-csv-json-viewer/) to inspect rows and types with DuckDB, or the [file converter](/tools/csv-json-parquet-converter/) to change formats without choosing how to flatten keys.
