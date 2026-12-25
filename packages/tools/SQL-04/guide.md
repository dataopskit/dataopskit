## How to use

1. Drop a Parquet, CSV or JSON file anywhere on this page, or click **Choose a file**. **Load sample data** opens the example orders CSV and fills its query without running it. Once a file has loaded, the cursor is in the editor.
2. Your file becomes the table `"input"`. Write one query in the editor, for example `SELECT region, count(*) FROM "input" GROUP BY region`. Press Ctrl + Space to see keyword and column suggestions.
3. Press **Run**, or Ctrl/⌘ + Enter. **Cancel** stops a long query; every Run stops after 30 seconds.
4. To save the result, click **CSV**, **JSON**, **NDJSON** or **Parquet** above it. The file holds the full result, not only the rows shown, up to 1,000,000 rows. **Copy as Markdown** copies the result as a table for a ticket or a pull request. With more than 20 rows, the button reads **Copy first 20 rows as Markdown**.
5. Click **Chart** above the result to draw it. A category and a number make a bar chart, a date and up to three numbers make a line chart, and two numbers make a scatter chart. Change the chart type and the columns, then click **Download SVG** to save the picture. **Table** brings the rows back.
6. To JOIN or UNION with other files, click **Add a table** under **Tables**. Each file becomes a named table from its file name, for example `orders_2024.csv` as `orders_2024`, which you can **Rename** or **Remove**. Up to 4 tables in all, holding up to 256 MiB of data together: `SELECT * FROM "input" JOIN customers USING (customer_id)`. Closing the main file closes them all.
7. Use **Preview**, **Profile** and **DDL** on the same file without dropping it again.

## Examples

**Exact big numbers.** `SELECT sum(order_id) FROM "input"` returns a `HUGEINT`, shown digit for digit. Big integers never pass through a JavaScript number.

**DuckDB's friendly SQL.** `FROM "input" LIMIT 5`, `SUMMARIZE "input"` and `DESCRIBE "input"` all work, as do `WITH` queries and `VALUES`.

**A query from a file or a link.** Drop a `.sql` file, or open a link someone shared, and the query appears in the editor. A link ending in `#sample` opens the sample orders file with its query. Nothing runs until you press **Run**.

**Save an aggregate as Parquet.** Run `SELECT region, sum(quantity) AS units FROM "input" GROUP BY region`, then click **Parquet**. The `HUGEINT` sum is written as `DECIMAL(38,0)`, so every digit survives.

**Chart a trend.** Run `SELECT left(ordered_at::VARCHAR, 10)::DATE AS day, sum(amount) AS revenue FROM "input" GROUP BY day ORDER BY day`, then click **Chart**: one line, by day. Hover or use the arrow keys to read each point with its exact value.

## Gotchas

- **Charts draw part of a big result.** A chart draws the first 500 rows, or the first 40 as bars. Use `GROUP BY` or `LIMIT` to choose what it shows. Rows with a NULL, NaN or infinite value are left out, and the chart says how many.

- **One statement per Run.** `SELECT 1; SELECT 2` is refused before either runs (`MULTIPLE_STATEMENTS`). Semicolons inside strings, quoted names and comments are fine.
- **Read-only.** `CREATE`, `INSERT`, `COPY`, `LOAD`, `INSTALL`, `ATTACH`, `SET`, `PRAGMA`, `CALL` and `EXPLAIN` are blocked (`STATEMENT_BLOCKED`), even where DuckDB would accept them.
- **Only your files.** Query them as `"input"` and the names under **Tables**. Functions that read or list files (`read_csv`, `glob`, `parquet_metadata`…), a file path used as a table (`FROM 'x.csv'`, or `histogram('x.csv', col)`: write `histogram('input', col)`), SQL run or planned from text (`query()`, `json_serialize_plan()`) and functions that change the engine (`checkpoint()`, `write_log()`) are refused with `STATEMENT_BLOCKED` before anything runs. Underneath, the engine is locked down before it reads anything, and any other attempt to reach a URL or path fails with `ACCESS_DENIED`.
- **Up to 1,000 rows shown.** If a query returns more, the page keeps the first 1,000 and says so with `ROW_LIMIT`. Add `LIMIT` or aggregate.
- **A wide result shows fewer rows.** The table draws at most 25,000 values, so a result with more than 25 columns shows fewer rows and says so: 41 of 300 rows for 600 columns. That keeps the page quick: drawing 1,000 rows of 600 columns stopped the page for several seconds. The chart and downloads still use every row.
- **Quote mixed-case names.** DuckDB matches column names without regard to case, but a name with spaces or symbols needs double quotes: `"order date"`.
- **Single quotes for text.** `WHERE region = 'EU'` compares with the text EU. `"EU"` in double quotes means a column named EU.
- **Downloads run the query again**, the one that produced the result on screen, even if you have edited it since. They stop after 2 minutes, like a Run stops after 30 seconds, and **Cancel download** stops them sooner.
- **More than 1,000,000 rows?** The download is refused (`EXPORT_LIMIT`) rather than cut short. Filter, aggregate or add `LIMIT`.
- **CSV:** a header, commas, and double quotes around any field with a comma, quote or line break. SQL NULL is an empty field; empty text is `""`. Nothing is escaped for spreadsheets: a value starting with `=` stays as it is, so open untrusted files with care. There is no byte order mark, so some versions of Excel need **Data → From Text/CSV** to read UTF-8.
- **JSON and NDJSON** write numbers with every digit: `9007199254740993`, not a rounded float. JavaScript's `JSON.parse` would round integers above 2^53, so read them as text or BigInt. Decimals are written by value, so `12.50` becomes `12.5`. JSON has no form for a floating-point `NaN` or `Infinity`, so a JSON or NDJSON download of a result that holds one is refused with `JSON_NONFINITE`, naming the column, rather than saved as a file JSON readers reject or with the values silently turned into `null`. CSV (`nan` or `-nan`, `inf`, `-inf`) and Parquet keep them. To get JSON anyway, turn them into NULL in the query: `CASE WHEN isnan(x) OR isinf(x) THEN NULL ELSE x END`.
- **Parquet** keeps column types. `HUGEINT` columns are written as `DECIMAL(38,0)`, because DuckDB would otherwise write them as rounded doubles. A value too large for that fails the download, and a `HUGEINT` inside a list or struct is refused: use CSV or JSON for those.
- **After a cancel or the time limit** the engine restarts and reloads your file, so the next Run works as before.

## FAQ

**Is my file or my query uploaded?** No. Both stay in this tab. **Copy share link** shares the query only if you tick **Include the query in the link**, and never your file. The query is kept after `#`, which browsers don't send to the server.

**Can I run COPY to save a file?** No: `COPY` is still blocked in the editor. The download buttons build their own fixed statement around your checked query. DuckDB writes the file into memory under its locked `/user/` folder, and the browser saves it from a `blob:` link. Nothing is uploaded.

**Why 30 seconds?** A runaway query would freeze the engine for every panel on the page. The limit is enforced from outside the engine, so it works even when DuckDB is busy.

**Does it work offline?** Yes, once you have clicked **Make available offline** in the header and it says **Ready**.
