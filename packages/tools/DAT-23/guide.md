## How to use

Paste a recursive listing or choose a folder. Paths include the selected folder name. For gsutil listings the checker removes the bucket prefix. CSV needs a header with path and size in bytes. An optional modified column accepts ISO timestamps. Quote paths containing commas.

Set a pattern like `orders/YYYY/MM/DD/HH/*.csv` and an inclusive UTC range. A star matches within one path segment. Enter a fixed offset such as `-05:00` for timestamps without a zone. Explicit offsets take precedence.

## Worked example

Try the sample. January 2 is missing, January 3 has an empty file and stray.txt falls outside the pattern. Even empty files count toward coverage.

## What the findings mean

A file is late after its UTC partition closes plus the grace hours. Out of order means a later partition arrived earlier. The minimum size is in bytes. Review unexpected paths before assuming gaps are real. CSV downloads prefix formula-like text with an apostrophe.
