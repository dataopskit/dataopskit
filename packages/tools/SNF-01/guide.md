## How to use

1. Click **Copy generator SQL** above (or expand **Snowflake export query**) and adjust `lookback_days` (`1`–`365`) if needed.
2. Run the query in **Snowsight** or **SnowSQL** using an active role that can read `SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY` (for example through the `SNOWFLAKE.USAGE_VIEWER` database role) and a usable warehouse. See Snowflake's [Account Usage access guide](https://docs.snowflake.com/en/sql-reference/account-usage) and [database roles reference](https://docs.snowflake.com/en/sql-reference/snowflake-db-roles).
3. Export the result as CSV with column headers:
   - **Snowsight:** download the query result grid as CSV.
   - **SnowSQL:** export as CSV with headers and suppress terminal banners, timing, and row-count footers (for example `-o output_format=csv -o header=true -o friendly=false -o timing=false`).
4. Choose the CSV file, drop it onto the import area, or paste it into the box. Everything stays on your machine; check the coverage count (`eligible of observed`) beside every total.

**Active and idle by warehouse.** A bar chart ranks the top 10 warehouses by credits, each split into query-attributed (active) and idle credits, and names the warehouse with the most idle credits across the export. Enter a price per credit to see its cost.

## Examples

**Try a sample** loads two weeks of synthetic metering for a business-hours analytics warehouse, a nightly ETL warehouse, and a mostly idle sandbox. Two ETL hours are missing attribution.

Idle share divides idle credits by compute credits for hours with both measures. If eligible compute is zero, the percentage is unavailable. Enter your own USD rate per credit to estimate the cost of idle credits at that rate. The rate stays in this report until you clear it or run another export.

Ten compute credits and seven credits attributed to queries give three idle credits. If a second hour used five compute credits but has no attribution, the partial total stays three, with coverage of one out of two hours (`1 of 2`).

A warehouse with zero compute and zero attributed credits has zero idle credits. A warehouse with missing attribution for every hour has an unavailable total, and days with no eligible hours are omitted from the daily trend chart rather than plotted as zero.

## Why can recent hours be missing?

Most metering columns can lag up to three hours, and cloud services and query attribution can take up to six hours to arrive. Adaptive Warehouses also have no query attribution in this view. Missing attribution alone cannot identify the cause.

The `INFORMATION_SCHEMA.WAREHOUSE_METERING_HISTORY` table function omits `CREDITS_ATTRIBUTED_COMPUTE_QUERIES` and `WAREHOUSE_ID` and is generally deprecated; use the Account Usage export query above for this report. [Snowflake `WAREHOUSE_METERING_HISTORY` reference](https://docs.snowflake.com/en/sql-reference/account-usage/warehouse_metering_history)
