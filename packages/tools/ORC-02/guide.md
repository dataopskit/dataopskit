## How to use

1. Pick a scenario, or type a schedule: a 5-field cron expression such as `0 9 * * *`, or a preset such as `@daily`.
2. Choose the **Timetable**. Airflow 3 runs a bare cron string with `CronTriggerTimetable`; Airflow 2 used `CronDataIntervalTimetable`.
3. Set `start_date` (with `Z` or an offset), the DAG's time zone, `catchup`, and **Now**: the moment the DAG is first scheduled.
4. The runs update once you stop typing; **Explain runs** runs at once. Read the timeline, then the table. Select a run to see its template values.

**Timeline.** Each timeline row is a button: click it, or focus it and use the arrow keys, Home and End, to show that run's template values in the table below.

## The two timetables

- **`CronDataIntervalTimetable`** triggers a run at the end of each data interval. Its `logical_date` is `data_interval_start`, and the run waits until `data_interval_end` (its `run_after`). This was the default in Airflow 2.
- **`CronTriggerTimetable`** runs at each cron tick. By default `data_interval_start` and `data_interval_end` are both the trigger time, and so is `logical_date`. Airflow 3 uses it for a bare cron string, because `[scheduler] create_cron_data_intervals` now defaults to `False` (it was `True` in Airflow 2).

## Examples

**Daily, UTC.** With `@daily` and `CronDataIntervalTimetable`, the run whose `logical_date` is Monday 2026-12-07 covers Monday and starts at 2026-12-08T00:00Z, when Monday is over. Under `CronTriggerTimetable` the run with that `logical_date` starts at 2026-12-07T00:00Z.

**DST.** `@daily` in `America/New_York` keeps midnight local time. On 2027-03-14 clocks spring forward, so that day's interval lasts 23 hours. On 2027-11-07 they fall back, so it lasts 25 hours. The timeline marks those bars and the table flags them.

**Catchup.** With `catchup` on, every tick since `start_date` gets a run, and the ones already past are due at once. With `catchup` off, Airflow starts from the latest one: the most recently completed interval, or the latest tick for a trigger timetable.

## Gotchas

- **`ds` is the logical date, not the run date.** Under `CronDataIntervalTimetable` a daily run with `ds = 2026-12-07` runs on 2026-12-08.
- **Templates are in UTC.** Airflow renders template datetimes in UTC. A DAG at local midnight in `Asia/Tokyo` has a `ds` from the previous day.
- **Cron follows the DAG's time zone and DST; a timedelta schedule doesn't.** A tick in a spring-forward gap moves later by the gap, and a tick in the repeated fall-back hour runs once, at the later instant. Only a schedule that fires every hour runs both repeated hours and skips the gap.
- **Day-of-month and day-of-week are ORed** when both are set, as in croniter: `0 0 1 * MON` runs on the 1st and on every Monday. A bare `*` in either list makes them ANDed again: `0 0 *,15 * MON` runs on Mondays only. `*/1` and `1-31` still count as set (`0 0 1-31 * MON` runs daily), unless the other day field contains a `*`: `0 0 1-31 * */2` runs on every second weekday only. This follows croniter's `_expand`.
- **`run_id` here is an illustration.** In Airflow 3 its timestamp comes from `run_after`; Airflow 2 used the logical date.

## FAQ

**Is anything sent anywhere?** No. Everything is computed in this page. A shared link holds the settings; your schedule and `start_date` go in it only if you tick the box. Opening a link fills the form but doesn't run.

**Why does my DAG not match?** The preview models only the timetable. Scheduler state, `max_active_runs`, pools, a paused DAG, manual or asset-triggered runs, custom timetables and scheduler delays all change what really runs.

**Does it work offline?** Yes, once you have clicked **Make available offline** in the header and it says **Ready**.

**Related tools:** [Scheduler-aware Cron Lab](/tools/scheduler-cron-lab/) explains each cron field. [UTC & Timezone Converter](/tools/utc-timezone-converter/) converts single instants.

## Sources

Airflow 3.4 documentation:
- [DAG Runs](https://airflow.apache.org/docs/apache-airflow/stable/core-concepts/dag-run.html): runs scheduled after their data interval ends; with catchup off, a single run for the most recent tick or the most recently completed interval.
- [Timetables](https://airflow.apache.org/docs/apache-airflow/stable/authoring-and-scheduling/timetable.html): a bare cron string resolves to `CronTriggerTimetable` when `create_cron_data_intervals` is `False` (the Airflow 3 default; `True` in Airflow 2.x); `logical_date` is `data_interval_start`; zero-width trigger intervals; `catchup` defaults to `False`; the `run_id` timestamp comes from `run_after`.
- [Templates reference](https://airflow.apache.org/docs/apache-airflow/stable/templates-ref.html): `ds`, `ds_nodash`, `ts`, `logical_date`, `data_interval_start`, `data_interval_end`.
- [Time zones](https://airflow.apache.org/docs/apache-airflow/stable/authoring-and-scheduling/timezone.html): cron schedules respect DST; timedeltas don't; templates stay in UTC.
- [Timetables in Airflow 2.10](https://airflow.apache.org/docs/apache-airflow/2.10.5/authoring-and-scheduling/timetable.html): a cron string selects `CronDataIntervalTimetable`.

Airflow source (apache/airflow `main`, `airflow-core/src/airflow/`): `timetables/interval.py` and `timetables/trigger.py` for the first run with and without catchup, `timetables/_cron.py` for DST gaps and folds, and `utils/dates.py` for the presets.
