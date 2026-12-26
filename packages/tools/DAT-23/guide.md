## How to use

Paste a recursive listing or choose a folder. Paths include the selected folder name. For gsutil listings the checker removes the bucket prefix. CSV needs a header with path and size in bytes. An optional modified column accepts ISO timestamps. Quote paths containing commas.

Set a pattern like `orders/YYYY/MM/DD/HH/*.csv` and an inclusive UTC range. A star matches within one path segment. Enter a fixed offset such as `-05:00` for timestamps without a zone. Explicit offsets take precedence.

## Worked example

Try the sample. January 2 is missing, January 3 has an empty file and stray.txt falls outside the pattern. Even empty files count toward coverage.

## What the findings mean

A file is late after its UTC partition closes plus the grace hours. Out of order means a later partition arrived earlier. The minimum size is in bytes. Review unexpected paths before assuming gaps are real. CSV downloads prefix formula-like text with an apostrophe.

## Gotchas

Use dates like YYYYMMDD, ordersYYYYMMDD.csv or yYYYY/mMM/dDD. For hourly partitions use YYYY-MM-DDTHH or YYYYMMDDTHH and bounds like 2026-01-01T00. Letters inside SUMMARY are literal. The report lists missing partitions first. Files outside the range are listed separately and skipped for size and arrival checks. Zero grace means a daily delivery must arrive by midnight UTC as the day ends.

## FAQ

**Why is a repeated name sometimes allowed?** The same filename can recur across partitions. A duplicate filename requires the same basename and byte count within the same date or hour and matching key=value folders, such as region=us. Repeating the full path is a separate finding. Unmatched paths skip filename comparisons.

**What counts as a possible copy?** A sibling named like part-a (1).parquet or part-a-copy.parquet must match the original size in the same folder. Upload times can differ. This is a hint only. No file contents are read.

**What if I see MANIFEST_CHECK?** Paste the manifest text or drop a folder. For a CSV, the message names the line to fix. A value that contains a quote needs quotes around it and the inner quote doubled, as in `"part-a""b"".parquet"`. CSV paths lose their s3:// or gs:// bucket prefix, so check one bucket at a time. Use a pattern relative to that bucket.
