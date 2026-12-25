## How to use

1. Click **Copy generator SQL** above, or expand **Snowflake export query**. Change `lookback_days` (`1`–`365`) if you need a different window.
2. Run the query in **Snowsight** or **SnowSQL** with a warehouse you can use and an active role that can read `SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY`, for example through the `SNOWFLAKE.USAGE_VIEWER` database role ([database roles](https://docs.snowflake.com/en/sql-reference/snowflake-db-roles), [Account Usage](https://docs.snowflake.com/en/sql-reference/account-usage)).
3. Export the result as CSV with column headers:
   - **Snowsight:** select **Download results** and pick CSV ([Snowsight queries](https://docs.snowflake.com/en/user-guide/ui-snowsight-query)).
   - **SnowSQL:** use CSV output with headers, and turn off the startup messages and the row count and timing line: `-o output_format=csv -o header=true -o friendly=false -o timing=false` ([SnowSQL options](https://docs.snowflake.com/en/user-guide/snowsql-config)).
4. Click **Choose a file**, drop the CSV on the import area, or paste it into **Paste CSV** and click **Analyze CSV** (or press Ctrl+Enter, ⌘+Enter on Mac). Check the coverage, such as `490 of 492`, beside each total. Enter **Your price per credit** to see an estimated cost.

The file stays on your machine. The report shows idle credits by day, by warehouse and by hour. **Active and idle credits by warehouse** charts the 10 warehouses with the most credits, and **Most idle** names the warehouse with the most idle credits across the whole export.

## Worked examples

**The sample.** **Try a sample** loads two weeks of synthetic metering for a business-hours analytics warehouse, a nightly ETL warehouse and a sandbox that stays on. The result is **Partial idle credits** `428.5`, with coverage `490 of 492`. The line under the chart reads `Most idle: SANDBOX_WH, 328.5 of 336 credits idle.`

**An export with missing attribution.** `ETL_WH` has two hours. The first used 10 compute credits, 7 of them attributed to queries. The second used 5 compute credits, and `CREDITS_ATTRIBUTED_COMPUTE_QUERIES` is empty. The tool warns `Some hours lack compute or attribution (1 of 2 warehouse-hours covered). Totals cover complete hours only.` The total is **Partial idle credits** `3`, with coverage `1 of 2` and an idle share of `30.00%`. In **Hourly detail**, the second hour shows `Unavailable` for query-attributed and idle credits. If every hour lacks attribution, the total is `Unavailable`, not zero.

**The most idle warehouse is a small one.** In one day, `TRANSFORM_M_WH` runs for 8 hours at 4 credits an hour, and queries use 3.75 of each hour. `REPORTS_XS_WH` uses 1 credit an hour for all 24 hours but runs queries in only 2 of them, for 0.5 credits each. The chart puts `TRANSFORM_M_WH` first, with 32 credits. But `Most idle: REPORTS_XS_WH, 23 of 24 credits idle.` With a price of `3.00` per credit, the line adds `($69.00)`, and **Estimated idle cost** for the export is `$75.00`. In **By warehouse**, `REPORTS_XS_WH` has an idle share of `95.83%` and `TRANSFORM_M_WH` `6.25%`. A small warehouse that never suspends can waste more than a big one that does.

## Gotchas

- **Idle means compute with no query attributed.** Snowflake's `CREDITS_ATTRIBUTED_COMPUTE_QUERIES` covers query execution only and leaves out warehouse idle time. The tool subtracts it from `CREDITS_USED_COMPUTE`, as Snowflake's own idle-cost example does ([metering view](https://docs.snowflake.com/en/sql-reference/account-usage/warehouse_metering_history)).
- **Recent hours can lack attribution.** The view can lag up to 3 hours, and `CREDITS_USED_CLOUD_SERVICES` and `CREDITS_ATTRIBUTED_COMPUTE_QUERIES` up to 6 hours ([metering view](https://docs.snowflake.com/en/sql-reference/account-usage/warehouse_metering_history)). So the last hours of a fresh export can show `Unavailable`.
- **Adaptive Warehouses have no attribution.** Snowflake leaves `CREDITS_ATTRIBUTED_COMPUTE_QUERIES` NULL for them ([metering view](https://docs.snowflake.com/en/sql-reference/account-usage/warehouse_metering_history)), so their idle credits are `Unavailable`. Missing attribution alone can't tell lag from an Adaptive Warehouse.
- **Credits are not your bill.** `CREDITS_USED` includes cloud services and can be more than the credits billed ([metering view](https://docs.snowflake.com/en/sql-reference/account-usage/warehouse_metering_history)). Cloud services are charged only when they pass 10% of the day's warehouse use ([compute cost](https://docs.snowflake.com/en/user-guide/cost-understanding-compute)). The tool uses compute credits only, and the cost is idle credits times the price you enter.
- **Idle credits are not savings.** Each resume bills at least 60 seconds ([compute cost](https://docs.snowflake.com/en/user-guide/cost-understanding-compute)), and suspending drops the warehouse cache, which can slow the first queries after a resume ([warehouse considerations](https://docs.snowflake.com/en/user-guide/warehouses-considerations)). `AUTO_SUSPEND` defaults to 600 seconds, and `0` or `NULL` means never ([CREATE WAREHOUSE](https://docs.snowflake.com/en/sql-reference/sql/create-warehouse)). Hourly rows can't show how long each idle gap was.
- **Timestamps need an offset.** `2026-12-01 02:00:00` with no `Z` or `+0000` gives `Record 1: invalid START_TIME or missing timezone.` The export query writes UTC with `Z`.
- **Rows without a positive warehouse ID are left out.** The tool says so, for example `1 record lacked a positive warehouse ID and was excluded.`
- **The Information Schema function won't work.** `INFORMATION_SCHEMA.WAREHOUSE_METERING_HISTORY` has no `WAREHOUSE_ID` or `CREDITS_ATTRIBUTED_COMPUTE_QUERIES`, and Snowflake calls it generally deprecated ([table function](https://docs.snowflake.com/en/sql-reference/functions/warehouse_metering_history)). Its CSV gives `Missing WAREHOUSE_ID, CREDITS_ATTRIBUTED_COMPUTE_QUERIES. Use the Snowflake export query at the top of this page.`

## FAQ

**Why does it say Partial idle credits?**
Some warehouse-hours lack compute or attribution. The total covers only the hours that have both, and the coverage count says how many.

**Why isn't the biggest bar the most idle warehouse?**
The chart ranks warehouses by total credits. Most idle compares idle credits across every warehouse in the export, including ones not in the chart.

**Does it tell me what to set AUTO_SUSPEND to?**
No. Hourly metering shows how many credits went unused, not how long each gap was. Look at query history before you change it.

**Is my export uploaded?**
No. The CSV is read in this browser tab, and share links never include it.
