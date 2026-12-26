## How to use

1. Drop a Parquet, CSV or JSON file anywhere on this page, or click **Choose a file**. To see how it works first, click **Try a sample**.
2. The first time, wait while the page downloads its local query engine (about 6 MB, with a progress bar) and starts it. DuckDB runs in your browser, locked down, and the file never leaves it.
3. Look at **Column shapes**: a card per column. Its strip shows present, NULL and empty-text rows. Below it, a number or date column has a histogram of its values, and a text column has its top values as bars. Hover a bar, or focus a chart and use the arrow keys, to read exact counts.
4. Read one row per column: missing (NULL), empty text, distinct values, the top three values with their counts, min and max, and for numbers the mean, median and sample standard deviation.
5. To keep the profile, click **CSV**, **JSON** or **NDJSON**, or **Copy as Markdown** for a ticket. Each file has one row per column. Top values are a list of `{value, count}`; in CSV they're written as JSON text.
   For documentation, use **Data dictionary**: **CSV** or **Markdown** saves one row per column with its type, the share of NULL records, the distinct count, sample values and an empty `description` column to fill in. **Copy dictionary as Markdown** copies every column, not just the first 20. In the downloads, as on the page, numbers inside a list or object stay numbers with every digit, such as `{"n":1}`; only text is in quotes.
6. Switch to **Preview**, **DDL** or **SQL** to keep working on the same file.

## Examples

**Exact big integers.** A BIGINT column holding `9007199254740993` reports that exact mean and median. A JavaScript number would show `9007199254740992`. Sums are taken in 128-bit integers and divided exactly.

**Decimals keep their scale.** A `DECIMAL(10,2)` column with `12.50` and `0.50` shows min `0.50` and max `12.50` as written. The mean `6.5` and standard deviation `8.485281` are derived, so they're rounded to at most six decimals, half to even, without trailing zeros.

**NULL versus empty.** In a CSV, an unquoted empty field is NULL and counts as **missing**. A quoted `""` is empty text: it counts as **empty**, as a distinct value and as a top value. The word `NULL` is ordinary text.

## Gotchas

- **Every record is profiled**, not just the 100 the preview shows.
- **Top values** are ordered by count, then by where each value first appears in the file. NULL is never a top value.
- **Histograms** leave out NULL, NaN and Infinity, and have up to 16 equal bins. A whole-number column with 16 values or fewer gets one bin per value. Shapes cover the first 100 columns; the table covers them all.
- **Files with hundreds of columns** show a progress bar and a **Cancel** button while they're profiled. Cancel keeps your file open, and **Profile again** starts over. 1,000 columns took about 2 seconds and 5,000 about 25 in a test on a laptop, with a few rows each.
- **Min and max on text** use UTF-8 byte order: `Z` sorts before `a`, and `é` after both.
- **Nested values** (lists, structs, maps) get counts and top values but no min, max or averages.
- **CSV types come from the viewer.** Decimals, dates, timestamps and Booleans in a CSV are typed (see the Preview tab), so `amount` gets an exact mean and median and `ordered_at` a min and max in time order. A column with a value that doesn't fit stays text and is profiled as text; pick another type in the Preview tab to change that. Boolean columns get counts and top values, but no min or max.
- **Above 100,000 rows** the distinct counts are estimates, and top values, medians and nested distinct counts are not computed. The page says so.
- **Huge sums.** If an exact sum overflows even 128 bits, that statistic comes from floating point and the page warns you.
- **NaN and Infinity.** A floating-point column that holds `NaN` or `Infinity` can give those as its min or max. Its mean, median and standard deviation cover the finite values only, and a `NON_FINITE_VALUES` warning says how many were left out. JSON has no form for `NaN` or `Infinity`, so the JSON and NDJSON downloads are refused with a message naming the column; the CSV download keeps them.

## FAQ

**Is my file uploaded?** No. It's read in this tab and registered with the local engine under a generated name. Check DevTools → Network: only the site's own files load.

**Why is the standard deviation empty for one row?** The sample standard deviation divides by n − 1, so it's undefined for a single value.

**Does it work offline?** Yes, once you have clicked **Make available offline** in the header and it says **Ready**.
