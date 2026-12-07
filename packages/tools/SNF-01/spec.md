# SNF-01 · Warehouse idle credits

Run the [generator](generator.sql) yourself and export the result grid as CSV with headers. The lookback covers completed hours, including hours whose attribution may still be delayed. The query sets the output timestamps to UTC independently of worksheet display settings. Access and latency are documented in [Account Usage](https://docs.snowflake.com/en/sql-reference/account-usage) and the [metering view reference](https://docs.snowflake.com/en/sql-reference/account-usage/warehouse_metering_history).

## Import contract

The following import and diagnostic rules are SNF-01 design choices under decisions D-013 and D-017. From Snowsight use the result download. From SnowSQL use CSV output with headers and suppress terminal banners, timing, and row-count text. Both clients feed the same parser.

- Require all eight named output columns from the generator. Decode CSV quoting (including doubled quotes), strip an initial UTF-8 BOM, trim header whitespace and compare names case-insensitively. Ignore extra columns. Missing or ambiguous required headers reject the file.
- Apply the generator’s positive-ID filter to unfiltered CSVs before validating warehouse-hour keys or credit values. Skip rows with zero, negative, empty or NULL warehouse IDs and report the number skipped. Malformed nonnumeric IDs still produce INVALID_ROW. A warehouse name alone never triggers exclusion. Skipped rows count toward the raw export-size warning but produce no warehouse entries or row results and do not count toward coverage. With only skipped rows, return unavailable and coverage [0, 0]. [Snowflake warehouse cost examples](https://docs.snowflake.com/en/user-guide/cost-exploring-compute)
- Treat warehouse ID as a decimal identifier and warehouse name as display text. Parse start and end as instants with explicit offsets, including Z. Accept a `T` or a space between date and time, and an optional space before the offset (`+0000`, `+00:00` or `Z`), as in Snowflake's default `TIMESTAMP_TZ` output `2026-11-01 00:00:00.000000 +0000`. Accept up to 9 fraction digits, but only zeros past milliseconds, so precision is never dropped silently (#179). Identify a warehouse-hour by ID and UTC start instant. Reject duplicate keys, including equivalent offsets, before aggregation. Reject malformed CSV, invalid keys or intervals other than one elapsed hour.
- Parse credit fields as exact decimal values. An empty field or NULL (case-insensitive) means missing. Zero is a measured value. Reject malformed or negative credit values and attribution above compute as inconsistent input. Keep the original export available to the user for inspection.
- For accepted records, preserve CSV order in row results. Idle credits equal compute minus query-attributed compute when both exist. Otherwise show unavailable. Sum only eligible rows within each warehouse or time group and overall. Show eligible and observed row counts beside the sum. A group with no eligible rows has an unavailable total, including an empty export. Cloud services and total usage never enter the subtraction. [Metering columns and example](https://docs.snowflake.com/en/sql-reference/account-usage/warehouse_metering_history)

## Diagnostics and fixture conventions

Under D-013 and D-017, fatal errors suppress all row results and totals. Validate headers before records. The paired expected JSON uses null for unavailable, and coverage as [eligible, observed] on successful imports. On rejected imports coverage is null. Diagnostics are distinct codes per file.

| Code | When and what to display |
|---|---|
| MISSING_COLUMN / AMBIGUOUS_COLUMN | Error. Name the missing or repeated required header. |
| INVALID_ROW | Error. Identify the record and invalid field or interval. |
| INVALID_CREDITS | Error. Identify the record and inconsistent credit field. |
| DUPLICATE_HOUR | Error. Identify the repeated warehouse ID and UTC start. |
| EXCLUDED_WAREHOUSE_ID | Info. Show how many records lacked a positive warehouse ID. |
| INCOMPLETE_CREDITS | Warning. Some records lack compute or attribution. Show coverage. |
| POSSIBLE_TRUNCATION | Warning at exactly 10,000 or 100,000 data records. Ask the user to compare against the source count. |
| EMPTY_EXPORT | Info. Valid headers with no records. |

The 10,000-row fixture uses a repeated-value expectation to keep its oracle reviewable. Expand the value the specified number of times in CSV order. Each of its 100 synthetic warehouses has 100 distinct hours and exactly one idle credit per hour. The lag fixture represents a snapshot taken at 2026-12-03 11:00 UTC. Its diagnostic is based on missing data, independent of when the fixture is opened. D-013 and D-017

## Limits shown in the report

“Credits describe the warehouse-hours present in your export. Adaptive Warehouses have no query attribution in this view. Recent attribution can take six hours to arrive. Missing attribution alone cannot identify the cause. Partial totals cover only rows with both measures. This export cannot establish idle duration, oversizing, or auto-suspend savings.” [Snowflake metering notes](https://docs.snowflake.com/en/sql-reference/account-usage/warehouse_metering_history) · D-013

## Q-010 proposal for the owner

Ship the Account Usage report first. Defer the reduced consumption report and in-SQL pseudonym toggle. The Information Schema function omits query attribution, is generally deprecated, and requires ACCOUNTADMIN or MONITOR USAGE. If a user imports that shape, identify the missing columns and direct them to the generator. A future reduced report could show consumption with idle credits explicitly unavailable. [Function reference](https://docs.snowflake.com/en/sql-reference/functions/warehouse_metering_history) · D-017 and Q-010
