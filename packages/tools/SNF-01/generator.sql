-- Run in your own Snowflake worksheet using a warehouse you can use.
-- Your active account role can read this view through SNOWFLAKE.USAGE_VIEWER.
-- https://docs.snowflake.com/en/sql-reference/account-usage
-- Most columns can lag 3 hours; cloud services and query attribution up to 6.
-- https://docs.snowflake.com/en/sql-reference/account-usage/warehouse_metering_history
-- Edit lookback_days (1–365). Export the result with column headers.
-- Times are compared as TIMESTAMP_TZ, which Snowflake compares in UTC, so the window is the same
-- whatever your session TIMEZONE (half-hour zones included). The 2-argument CONVERT_TIMEZONE
-- returns TIMESTAMP_TZ at offset +00:00, so DATE_TRUNC cuts on UTC hours.
-- https://docs.snowflake.com/en/sql-reference/functions/convert_timezone
WITH parameters AS (
    SELECT 7 AS lookback_days,
           DATE_TRUNC('hour', CONVERT_TIMEZONE('UTC', CURRENT_TIMESTAMP()))::TIMESTAMP_TZ AS end_utc
)
SELECT TO_CHAR(CONVERT_TIMEZONE('UTC', m.start_time), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS start_time,
       TO_CHAR(CONVERT_TIMEZONE('UTC', m.end_time), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS end_time,
       m.warehouse_id, m.warehouse_name, m.credits_used, m.credits_used_compute,
       m.credits_used_cloud_services, m.credits_attributed_compute_queries
FROM SNOWFLAKE.ACCOUNT_USAGE.WAREHOUSE_METERING_HISTORY AS m
CROSS JOIN parameters AS p
WHERE m.start_time::TIMESTAMP_TZ >= DATEADD(day, -p.lookback_days, p.end_utc)
  AND m.end_time::TIMESTAMP_TZ <= p.end_utc
  AND m.warehouse_id > 0  -- Exclude account-level pseudo-warehouses.
ORDER BY m.start_time, m.warehouse_id, m.end_time;
