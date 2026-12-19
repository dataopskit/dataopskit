## Generate a dim_date table

1. Enter a **Start date** and **End date** (`YYYY-MM-DD`) and pick the **SQL dialect** (`Snowflake`, `Databricks`, `BigQuery`, `PostgreSQL` or `DuckDB`).
2. Choose a **Fiscal pattern**: none, a **4-5-4 / 4-4-5 / 5-4-4** retail calendar, or a **Calendar-month fiscal year** starting on any month and day (including mid-month starts such as April 6).
3. Tick the column groups you want (`date_key`, calendar attributes, ISO and US weekdays, weekend flag, ISO 8601 week, US week).
4. Review the **Fiscal year summary** (any 53-week years are flagged) and the **Calendar preview**, then download the full CSV or copy the `CREATE TABLE` + `INSERT` SQL.

## Worked examples

- **NRF 4-5-4 retail calendar (2023–2029):** Default sample (`startDate = 2023-01-01`, `endDate = 2029-12-31`, `4-5-4`, start month February, Sunday–Saturday weeks, nearest week-end rule). Generates 2,557 days and flags **FY2023** (Jan 29, 2023 – Feb 3, 2024) and **FY2028** (Jan 30, 2028 – Feb 3, 2029) as 53-week years with 5 weeks in period 12 (Q4).
- **UK tax year (mid-month calendar fiscal year):** Set **Fiscal pattern** to *Calendar-month fiscal year*, **Fiscal start month** to `4` (April), and **Fiscal start day** to `6`. `2026-04-05` falls in FY2025 period 12 (Q4), and `2026-04-06` begins FY2026 period 1 (Q1, day 1).
- **Year-boundary ISO vs US week:** For `2025-12-29` (Monday), `iso_week_year` is `2026` and `iso_week` is `1` (because the week's Thursday is in 2026), while `us_week` is `53`. For `2023-01-01` (Sunday), `iso_week_year` is `2022` and `iso_week` is `52`, while `us_week` is `1`.

## Common gotchas

- **NRF 53-week rule:** Under the [National Retail Federation 4-5-4 Calendar](https://nrf.com/resources/4-5-4-calendar), weeks run Sunday through Saturday and each fiscal year ends on the Saturday closest to January 31 (within ±3 days, adding a 53rd week to January / period 12 whenever 4 or more days remain in January). Years 2017, 2023 and 2028 are 53-week NRF years.
- **Last-in-month vs nearest rule:** Some corporate calendars end on the *last* Saturday (or Sunday) strictly inside the anchor month rather than the nearest one. Switching **53-week year rule** to *Last week-end on or before anchor* ensures a fiscal year never crosses into the next calendar month, which shifts which years get 53 weeks.
- **ISO 8601 week vs US week:** `iso_week` starts on Monday and assigns week 1 to the week containing January 4 (the first Thursday), so dates in late December or early January can belong to an adjacent `iso_week_year`. `us_week` starts on Sunday and always places January 1 in week 1. Both are emitted with explicit names and session-independent SQL expressions (no dependence on Snowflake's `WEEK_START` session parameter).
- **Snowflake `SEQ4()` gaps:** Snowflake's documentation notes that `SEQ4()` is not guaranteed to be gap-free on large row counts, so the generated Snowflake SQL uses `ROW_NUMBER() OVER (ORDER BY SEQ4()) - 1` over `TABLE(GENERATOR(ROWCOUNT => N))`.
- **Unverified dialect specifics:** The DuckDB output is executed in CI against DuckDB itself. Snowflake, Databricks, BigQuery and PostgreSQL DDL and date-spine expressions follow each vendor's published syntax and are not executed against live cloud warehouses in CI; test in a dev schema before deploying.

## FAQ

**How does the generated SQL stay accurate on 53-week fiscal years?**
Rather than hiding fragile calendar math inside dialect-specific date formulas, the SQL embeds an explicit `fiscal_years` CTE listing each fiscal year's exact start date, end date and 53-week flag so you can audit every boundary in a pull request, then derives `fiscal_week`, `fiscal_month` and `fiscal_quarter` from that table.

**Why does a 53-week retail year add the extra week to period 12?**
Following the [NRF 4-5-4 convention](https://nrf.com/resources/4-5-4-calendar), the extra week extends the final period (January in a February-start retail year) from 4 weeks to 5 weeks, turning Q4 into 4-5-5 (14 weeks).

**Can I share my calendar configuration with a teammate?**
Yes. All inputs are calendar settings (no private data), so **Copy share link** encodes the entire configuration in the URL `#state=` fragment, which never leaves the browser. Opening the link fills the form without running it automatically.

**Does anything leave my browser?**
No. Every date row, CSV file and SQL script is computed locally in TypeScript with zero network requests.
