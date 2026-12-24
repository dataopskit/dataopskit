## How to use

1. Choose the scheduler profile before pasting the expression.
2. The page opens with a weekday example, already explained. The form starts at the current instant in your browser’s timezone. Change either field for your schedule. The preview excludes the start instant. Select **Try a sample** for a weekday schedule in the selected profile.
3. The preview updates once you stop typing; **Explain and preview** runs at once. Read the field interpretation, date rule and UTC/local matches together.

**Weekly cadence.** Above the next matches, a grid shows runs per hour for the 7 days from the start date, in the chosen timezone. Darker cells run more often (bands 0, 1, 2–5, 6–15, 16+). A dashed red outline marks an hour that daylight saving time skips, and an amber one an hour it repeats. Hover, or focus the grid and use the arrow keys, to read the exact count.

## Examples

For weekdays at 09:00, use `0 9 * * MON-FRI` in Unix, Airflow or Snowflake. In Quartz, use `0 0 9 ? * MON-FRI`. The first field in Quartz is seconds.

For the last day of each month, Snowflake accepts `0 9 L * *`. Quartz uses `0 0 9 L * ?`.

For the first Monday each month, Airflow’s croniter supports `0 9 * * MON#1`. Quartz uses `0 0 9 ? * MON#1`.

## How schedulers differ

| Profile | Fields | Sunday | Day fields | Execution considerations |
|---|---|---|---|---|
| Unix (Cronie) | Five | 0 or 7 | AND when either day field begins with *; otherwise OR | Machine timezone and daemon behavior matter |
| Quartz / Databricks Jobs | Seconds plus five, optional year | 1 | One day field is ? | Databricks enforces a minimum 10-second scheduling interval |
| Airflow | Five in this preview | 0 or 7 | Bare * in either day field uses AND; stepped fields and ranges use OR, except that a field listing every day (1-31, */1) counts as * when the other day field contains a * | Timetable, start_date and catchup determine Dag runs |
| Snowflake Tasks | Five, timezone configured separately | 0 | This preview assumes OR for two restricted fields; unverified on a live task | Task state and overlap policy affect execution |

This lab accepts the expression alone. Enter a Snowflake timezone in the timezone field rather than pasting a full USING CRON clause.

## DST and actual execution

The non-UTC preview enumerates wall-clock matches, skips missing local times, and includes both occurrences of repeated times. Offset-bearing output distinguishes repeated matches. Quartz and Airflow can apply additional DST rules. Airflow enumeration is limited to UTC here. Cronie’s manuals describe different layers. crontab(5) describes missing and repeated clock matches, which this preview enumerates. cron(8) describes extra daemon handling for fixed-time jobs, including immediate execution after a forward change and suppression of duplicate execution after a backward change. Check that daemon policy before interpreting the displayed matches as executions. [Cronie daemon behavior](https://github.com/cronie-crond/cronie/blob/master/man/cron.8)

Snowflake’s versioned Python API documents skipped spring times and repeated autumn times for tasks. Its current CREATE TASK field table leaves the two-restricted-day combination unspecified. The preview labels that OR assumption as unverified. Bare weekday L also stays outside the supported subset. [Snowflake task cron reference, API 0.9.0](https://docs.snowflake.com/en/developer-guide/snowflake-python-api/reference/0.9.0/_autosummary/snowflake.core.task.Cron)

Step expressions reset inside each field. For example, `*/5` in hours selects 00, 05, 10, 15 and 20. The gap from 20:00 to midnight is four hours. Cronie accepts a step after * or an explicit range, so write `5-59/15` for minutes 5, 20, 35 and 50. Quartz and Airflow also accept `5/15`. Single-value steps are outside the Snowflake preview. [Cronie parser](https://github.com/cronie-crond/cronie/blob/master/src/entry.c)

Airflow follows croniter’s default day rules. For `0 0 */2 * 1`, odd dates or Mondays may match. Cronie interprets that leading star differently and requires both conditions. These cases were confirmed with croniter 7.0.0, with regression fixtures preserving each profile’s behavior. A bare star in a list, such as `*,15`, still acts as a wildcard in croniter. [croniter source](https://github.com/pallets-eco/croniter/blob/main/src/croniter/croniter.py)

## Airflow data intervals

Airflow 3 normally uses CronTriggerTimetable for a bare cron schedule unless configured otherwise. CronDataIntervalTimetable creates runs after their data interval ends, with logical_date at its start. This preview displays cron boundaries. Check your version, timetable, start_date, catchup and deployment configuration when interpreting those boundaries.

## Limits and sharing

The lab searches five years, capped at year 2099 and 200,000 candidate times. An unsupported expression gives a diagnostic. W, L offsets, wrapping ranges and vendor extensions outside the documented subset need checking in the target scheduler. No preview executes a job.

Links exclude the cron expression by default. The optional input toggle includes it in the URL fragment. Opened links populate the form and wait for an explicit preview request.

## FAQ

**Why does changing profiles change the dates?**
The schedulers have different field counts, weekday numbering and day-combination rules. Use the profile matching the deployment target.

**Can I use Etc/UTC?**
Yes. UTC aliases resolve to UTC and are accepted for Airflow previews.

**Where can I inspect a single timestamp?**
Open the [UTC & Timezone Converter](/tools/utc-timezone-converter/) to inspect a timestamp and its date-specific offset.

## References

- [Cronie crontab syntax](https://github.com/cronie-crond/cronie/blob/master/man/crontab.5)
- [Quartz CronTrigger reference](https://www.quartz-scheduler.org/documentation/quartz-2.3.0/tutorials/crontrigger.html)
- [Databricks scheduled jobs](https://docs.databricks.com/aws/en/jobs/scheduled)
- [Airflow cron syntax](https://airflow.apache.org/docs/apache-airflow/stable/authoring-and-scheduling/cron.html)
- [Airflow Dag run intervals](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/dag-run.html)
- [Snowflake task schedules](https://docs.snowflake.com/en/sql-reference/sql/create-task)
