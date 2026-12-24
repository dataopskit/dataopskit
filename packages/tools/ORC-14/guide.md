## How to use

1. Pick a scenario, or type your own rows: an id, its `updated_at`, and when a query can first see it (`visible_at`). Use synthetic values; the pattern matters, not the data.
2. Set the run times, the cursor column or columns, `>` or `>=`, and a lookback. **Late rows arrive after** moves every row marked `late`.
3. Read the result: how many rows the runs miss, how many they read again, and the lookback that would have caught the misses.
4. Select a run in the timeline or the table to see its filter and its rows. Then copy the `WHERE` clause for your database.

Each run reads the rows that are visible and pass the filter, then saves the largest cursor value it has read. The next run starts from that saved value, often called the high-water mark.

## Worked examples

The first four scenarios load the same nine row versions at 10:00, 11:00, 12:00 and 13:00. Only the filter differs. Row 4 shares its `updated_at` with row 3 but becomes visible a minute after the first run. Row 7 is stamped 10:40 and becomes visible at 11:25, after the second run saved 10:50.

| Scenario | Misses | Repeat reads |
|---|---|---:|
| `updated_at >` | Rows 4 and 7 | 0 |
| `updated_at >=` | Row 7 | 3 |
| `(updated_at, id) >` | Row 7 | 0 |
| `updated_at >` with a 15-minute lookback | None | 4 |

- **A tie.** With `>`, the second run filters on `updated_at > 10:00`, so row 4 is skipped and no later run goes back for it.
- **A late row.** Row 7 is 10 minutes older than the saved value. `>=` and the composite cursor don't help. With `>`, it takes a lookback of 11 whole minutes, because a 10-minute window starts exactly at 10:40 and `>` leaves that out.
- **A fast clock.** In the last scenario one writer's clock is 50 minutes ahead. Its row saves 11:40 at the 11:00 run, and rows stamped 11:10 and 11:30 then fall behind it.

## Gotchas

- **Commit order is not timestamp order.** In PostgreSQL, `now()` and `CURRENT_TIMESTAMP` return the start time of the transaction ([PostgreSQL docs](https://www.postgresql.org/docs/current/functions-datetime.html#FUNCTIONS-DATETIME-CURRENT)). A transaction that runs for 20 minutes commits rows that are already 20 minutes old, so set the lookback longer than your longest write transaction.
- **`>=` and a lookback need an idempotent load.** Both read rows again on purpose. Merge on the key, or replace the whole window. A plain append stores duplicates.
- **A composite cursor still misses some ties.** A tied row that commits late with a *lower* id than the saved one is skipped. Use a lookback as well if ids can commit out of order.
- **A composite cursor needs its own predicate.** `updated_at > :ts AND id > :id` is wrong: it drops newer rows with lower ids. PostgreSQL compares `(updated_at, id) > (:ts, :id)` from left to right ([docs](https://www.postgresql.org/docs/current/functions-comparisons.html#ROW-WISE-COMPARISON)). The other dialects here get the expanded form, which needs no row comparison support.
- **Batches make ties worse.** If a run reads a limited number of rows, a batch can end in the middle of a tie, and `>` then skips the rest. Order by the full composite cursor. This tool doesn't simulate batch limits.
- **Precision can cause repeats or misses.** If the saved value is cut to milliseconds but the column holds microseconds, `>` reads the last row again every time. If it is rounded up, rows just below it are missed. Save the value at the column's full precision.
- **"Watermark" means something else in streaming.** In Apache Flink a watermark declares that event time has reached a point in the stream ([Flink docs](https://nightlies.apache.org/flink/flink-docs-stable/docs/concepts/time/)). This tool is about the saved value in a batch load. It doesn't model stream processing, and it doesn't plan backfills.

## How common tools filter

Checked in their documentation in December 2026. Defaults change, so confirm them for your version.

- **dbt** leaves the filter to you. The example in its [incremental models guide](https://docs.getdbt.com/docs/build/incremental-models) uses `>=` against the `max()` already in the target table. The [microbatch strategy](https://docs.getdbt.com/docs/build/incremental-microbatch) has a `lookback` setting, counted in batches, that reprocesses earlier ones.
- **Airbyte** promises at-least-once delivery. By convention its sources send rows again when the cursor is ambiguous, so an unchanged last row can arrive on every sync ([inclusive cursors](https://docs.airbyte.com/platform/using-airbyte/core-concepts/sync-modes/incremental-append#inclusive-cursors)).
- **Kafka Connect JDBC source** warns that its `timestamp` mode can miss rows that share a timestamp. It calls `timestamp+incrementing`, a composite cursor, its most robust mode ([overview](https://docs.confluent.io/kafka-connectors/jdbc/current/source-connector/overview.html)). Instead of looking back, `timestamp.delay.interval.ms` waits before it reads recent rows ([settings](https://docs.confluent.io/kafka-connectors/jdbc/current/source-connector/source_config_options.html)).
- **dlt** includes the start of the range by default and removes the rows it already loaded there ([cursor](https://dlthub.com/docs/general-usage/incremental/cursor)). Its `lag` setting is a lookback, in seconds for datetime cursors ([lag](https://dlthub.com/docs/general-usage/incremental/lag)).

## FAQ

**How long should the lookback be?**
Longer than the latest a row can become visible after its `updated_at`. Measure it if you can: compare `updated_at` with a load or commit time over a few weeks. The lookback suggested here covers only the rows you entered.

**Does a lookback replace reconciliation?**
No. It can't see hard deletes, changes that leave `updated_at` alone, or rows later than the window. Compare counts or keys with the source now and then, for example with [Data diff](/tools/data-diff/).

**Why does a run with nothing new still read a row?**
With `>=`, the row that set the saved value always equals it, so every run reads it again until something newer arrives.

**Is an increasing id a better cursor?**
It has no ties, but it never sees updates to old rows. Ids can also commit out of order, so a lower id may appear after a higher one was saved.

**Are my rows sent anywhere?**
No. The simulation runs in this page. A share link holds the settings, and holds your rows only if you tick the box.
