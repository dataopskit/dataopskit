# DBX-07 spec: Delta Lake transaction log explorer

Issue #114.

## Inputs

- Commit files from a table's `_delta_log`, as `{name, text}` pairs. A name may include folders (`_delta_log/00000000000000000003.json`); only the last segment is read.
- Commit names are a 20-digit version followed by `.json`.
- Classic, multi-part and UUID-named checkpoints are left out with `CHECKPOINT_SKIPPED`.
- `.crc` checksums, `_last_checkpoint` and `x.y.compacted.json` files are left out with `OTHER_LOG_FILES`.
- Any other name is left out with `NOT_A_COMMIT_FILE`.
- Limits: up to 2,000 files, 32 MiB each and 64 MiB in all.
- Options: a small-file size (1–4,096 MiB, default 16) and a second, larger size line (default 64).

## Replay

- Commits are replayed in ascending version order.
- Each line is one action: `add`, `remove`, `metaData`, `protocol`, `commitInfo`, `txn`, `domainMetadata`, `cdc`, `checkpointMetadata` or `sidecar`. Unknown action names are counted under `UNKNOWN_ACTION`. Malformed lines are skipped and listed under `MALFORMED_LINE`, up to 20 file:line references.
- Active files are the adds not later removed, keyed by `(path, deletion vector id)`. The deletion vector id is `storageType + pathOrInlineDv`, followed by `@offset` when an offset is set. A remove with no matching add counts under `UNMATCHED_REMOVE`.
- The latest `metaData` and `protocol` win. Compare column and partition snapshots independently. Gaps produce endpoint comparisons, including equal endpoints, outside the count of changes with a known version. Only changes attributable to a specific commit are marked in its row. Compare added, removed, retyped and nullability-changed column paths. Nested struct fields are flattened to dotted paths; structs inside arrays and maps are not.
- A commit's time is `commitInfo.inCommitTimestamp`, else `commitInfo.timestamp`. Without either it is unknown (`NO_TIMESTAMP`).
- A commit whose file actions all have `dataChange: false` is marked as a rearrangement.
- Records come from `numRecords` in each add's `stats`. The protocol defines it as the records in the data file, not the valid records of the logical file, so every record count is labelled or documented as physical. The total for the active files is shown only when every one has it. A `numRecords` that isn't a whole number from 0 up counts as missing.
- Live rows are the physical total minus each active deletion vector's `cardinality`, the rows it removes from its file. They are shown only when every active file has `numRecords` and every active deletion vector has a usable `cardinality`: a whole number from 0 to the file's `numRecords`. Otherwise the physical total is shown alone. Without deletion vectors the two are equal.
- History warnings:
  - a first version above 0 gives `PARTIAL_HISTORY`;
  - missing versions give `VERSION_GAP`, as ranges;
  - a second file with the same version gives `DUPLICATE_VERSION`, and only the first is read.

## Output

- The version range and whether the history is complete.
- Table details: id, name, format, partition columns, created time, properties, last readable columns with their version and protocol.
- One row per commit, with active files and bytes after it.
- Schema changes, and operation counts.
- File health for the active files: count, total bytes, smallest, median, 90th percentile and largest size, the share under each size line, physical records and live rows when known, and fixed size bins from under 1 MiB to 1 GiB and over.

## Unverified

- The keys of `stats` beyond `numRecords` and `minValues` are not confirmed against the protocol's per-file statistics appendix. Only `numRecords` is read.
- Operation names come from Delta Lake's `DeltaOperations.scala`. Databricks may write others.

## Sources

- [Delta transaction protocol](https://github.com/delta-io/delta/blob/master/PROTOCOL.md): Delta Log Entries, Checkpoints, Add File and Remove File, Deletion Vectors, Per-file Statistics, Action Reconciliation, Change Metadata, Protocol Evolution, Commit Provenance Information.
- [DeltaOperations.scala](https://github.com/delta-io/delta/blob/master/spark/src/main/scala/org/apache/spark/sql/delta/DeltaOperations.scala): operation names and metrics.
