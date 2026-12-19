## How to use

Open a local file. Confirm the business key, validity columns and optional boolean current flag. Select **Check history**. Each bar corresponds to a version in the table below it. Open versions extend to the right edge.

## Worked example

In the sample, A has a short February version inside a longer one. Coverage ends March 1 and resumes April 1. B has two current rows with different open markers. C has an inverted window and no current row. D has continuous coverage under the default convention.

## Reading the results

With `[from, to)`, touching windows are adjacent. With `[from, to]`, they overlap. For two DATE columns, the day after an inclusive end is adjacent. Rows with invalid or reversed dates do not extend coverage. A gap or overlap marks the later row.

NULL ends and the selected sentinel day count as open. Clear the date to use NULL alone. Mixed markers are checked across the file. Without a flag, open rows count as current. With a flag, check mismatches against the open ends. Current counts apply to whole keys, so review all versions for those keys. NULL key values group together.

The CSV includes the source row number, findings and imported values as text. NULL exports as an empty field. Formula-like text gets a leading apostrophe. The warehouse draft requires review before use.
