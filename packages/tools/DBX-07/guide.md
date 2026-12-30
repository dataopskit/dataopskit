## How to use

1. Open the `_delta_log` folder of a Delta table. Copy it down from storage first if it lives in S3, ADLS or GCS, for example with `aws s3 cp --recursive`, `azcopy` or `gsutil cp -r`.
2. Drop its `.json` commit files on the tool, or choose them, or choose the whole folder. Checkpoints and other files are left out and named in the report.
3. Read the report:
   - **Versions:** the range of readable commits and whether the file history is complete from version 0. Schema coverage is reported separately.
   - **Table:** the last readable columns and their version, partition columns, properties and table features.
   - **Commit history:** each commit's operation, files and bytes added and removed, and the active files after it.
   - **Schema changes:** which columns were added, removed, retyped or made nullable, and the version when known. Only changes with a known version count toward the total.
   - **Active file sizes:** the distribution of the files a reader would scan, with the share under your small-file line.
4. Change the two size lines and select **Explore log** to recount.

## Worked examples

- **A streaming table full of small files.** The sample's job adds 4 to 7 files of 0.6–6 MiB per micro-batch. After 16 batches, all 93 active files are under 16 MiB. OPTIMIZE at version 18 replaces 62 of them with 2, and by the last version 31 of 35 files (89%) are under that line. The OPTIMIZE row says "Files rearranged, data unchanged", because every file action has `dataChange: false`.
- **A schema change.** Version 13 adds `amount` and a `device` struct. Its nested fields are listed as `device.os` and `device.app_version`.
- **Deletion vectors.** Version 20 sets `delta.enableDeletionVectors` and upgrades the protocol to reader 3 and writer 7. The DELETE at version 21 removes one file and adds it back with a deletion vector, so the active file count stays the same. The vector removes 3 rows, so the **Active files** card shows 3 fewer live rows than physical records.

## Reading a Delta log Gotchas

- **One action per line.** A commit file is newline-delimited JSON, named by its version zero-padded to 20 digits. A line that doesn't parse is skipped and named, by file and line number. ([Delta protocol: Delta Log Entries](https://github.com/delta-io/delta/blob/master/PROTOCOL.md#delta-log-entries))
- **Files are keyed by path and deletion vector.** A remove cancels the add with the same `path` and deletion-vector id. Re-adding a file with a deletion vector replaces it rather than adding a second file. ([Delta protocol: Action Reconciliation](https://github.com/delta-io/delta/blob/master/PROTOCOL.md#action-reconciliation))
- **`numRecords` counts physical records.** A file's statistics still include the rows its deletion vector removes. Live rows subtract each vector's `cardinality`, and are left out when a file has no `numRecords` or a vector has no `cardinality`. ([Delta protocol: Per-file Statistics](https://github.com/delta-io/delta/blob/master/PROTOCOL.md#per-file-statistics))
- **The latest `metaData` and `protocol` win.** The columns shown come from the last readable schema. A partition change can still be visible when the column schema cannot be read. A missing partition list is unknown. An empty list means no partitions. ([Delta protocol: Action Reconciliation](https://github.com/delta-io/delta/blob/master/PROTOCOL.md#action-reconciliation))
- **Gaps in schema history.** If version 0 has `id`, version 1 is missing and version 2 has `id` and `amount`, the explorer shows the addition between versions 0 and 2. Either commit could have added it. Matching endpoints mean no net change, but intermediate changes remain unknown. The next readable snapshot provides a new baseline.
- **Unreadable commits.** Empty files and files with no recognized, readable actions are excluded from the commit count. If nothing can be read, the tool stops. Otherwise, malformed actions or unreadable commits make the history partial. Check the named files before relying on totals.
- **Impossible file sizes.** An `add` must give the file's size as a whole number of bytes. One that is missing, negative, fractional or too large to read exactly is left out and named by file and line, and the history counts as partial. ([Delta protocol: Add File and Remove File](https://github.com/delta-io/delta/blob/master/PROTOCOL.md#add-file-and-remove-file))
- **Unrecognized actions.** If a commit contains a readable action alongside an unrecognized one, the explorer reports the unknown action for information. It does not make the history partial on its own. See [Delta protocol evolution](https://github.com/delta-io/delta/blob/master/PROTOCOL.md#protocol-evolution).
- **Without version 0 the file counts are partial.** Delta cleans up old commits after a checkpoint. This tool doesn't read Parquet checkpoints, so it counts only the files your commits added. A remove of an older file is reported as unmatched.
- **Commit times can be missing.** Without in-commit timestamps, Delta takes a commit's time from the log file's modification time. A dropped file doesn't carry that, so this tool uses `commitInfo` only. ([Delta protocol: Commit Provenance Information](https://github.com/delta-io/delta/blob/master/PROTOCOL.md#commit-provenance-information))
- **`commitInfo` is free-form.** Operation names such as `WRITE`, `STREAMING UPDATE`, `OPTIMIZE`, `VACUUM START` and `VACUUM END` come from Delta Lake's source code ([DeltaOperations.scala](https://github.com/delta-io/delta/blob/master/spark/src/main/scala/org/apache/spark/sql/delta/DeltaOperations.scala)), not from the protocol. Other writers may record other names, or no `commitInfo` at all.

## FAQ

**Is any of my log uploaded?**
No. The files are read in this browser tab and never leave it. A log names storage paths, users, notebooks and clusters, so shared links never include it.

**Why is my active file count lower than the table's?**
The log you opened probably starts after version 0, or has gaps. Without the earlier commits or a checkpoint, the files they added are not known. The report says when the history is partial.

**What counts as a small file?**
Whatever you set: 16 MiB by default, with a second line at 64 MiB. Pick the lines that match your table, such as its optimize or auto-compaction target size.

**Can it read checkpoint Parquet files?**
Not yet. It reads the JSON commits only, and says how many checkpoint files it left out.
