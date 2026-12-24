# DAT-12 · Data quality rule generator

Profile the relation from [DAT-03](../DAT-03/spec.md) with [DAT-01](../DAT-01/spec.md) over every row, then suggest draft data-quality rules and write the chosen ones as dbt YAML, SodaCL YAML or a Great Expectations suite. Issue #45.

## Inference

Rules are suggested from observed facts only. Each carries a one-sentence reason and never claims anything about unseen data. Order: columns in schema order; within a column not_null, unique, accepted_values, range.

| Rule | Condition | Default |
|---|---|---|
| not_null | rows > 0 and missing = 0 | on |
| unique | not approximate, missing = 0, rows ≥ 2, distinct = rows | on, labelled "candidate key" |
| accepted_values | text column, not approximate, 2 ≤ distinct ≤ limit (2–50, default 10), distinct < non-NULL count, not every value a number, no value contains `'` | on |
| range | integer, decimal or float column with finite min and max | off, labelled "optional" |

No rules for an all-NULL column or an empty file. Nested columns get not_null only. Date and time ranges are outside this release. Every column that loses a rule for a reason other than "the condition is false" gets a note under **Not suggested**.

## Name

The model, dataset or suite name starts from the file name, by the rule [Schema to DDL](../SQL-07/spec.md) uses for its table name (`defaultTableName`): the extension goes, each run of other characters than letters, digits and `_` becomes `_`, a leading digit gets a `_` before it, and the result is cut to 63 characters. A file name with nothing usable gives `input`. The tool's `run` does the same when no name is given.

The field is editable. A typed name belongs to the file name it was typed for: it stays when a new delimiter or column type imports the same file again, and a file with another name starts from its own. Issue #134.

## Output

- **dbt:** `version: 2`, `models:`, one column entry per column with rules. `data_tests:` (dbt 1.8+) or `tests:` (before 1.8). With dbt 1.10.5+, test inputs go under `arguments:`. Columns whose names aren't lowercase snake_case get `quote: true`. Range uses `dbt_utils.accepted_range` with `min_value` and `max_value`.
- **SodaCL:** `checks for <name>:`, then `missing_count(col) = 0`, `duplicate_count(col) = 0`, `invalid_count(col) = 0:` with `valid values: [...]`, and `min(col) >= x` / `max(col) <= y`. Identifiers that aren't lowercase snake_case are double-quoted with `""` doubled. A schema-qualified name (`analytics.orders`, `wh.analytics.orders`, split at dots outside double quotes) becomes `checks for orders:` with a comment naming the schema: Soda Core v3 reads one identifier after `checks for` and prefixes it with the data source's own `schema` setting, so a dotted name would be qualified twice (see [guide.md](guide.md#sources)).
- **Great Expectations (GX Core 1.x):** `{ "name": "<name>_suite", "expectations": [{ "type", "kwargs", "meta" }], "suite_parameters": {}, "meta": {} }`.

Strings are YAML plain scalars only when no YAML version reads them as anything else (identifiers that aren't `yes`, `no`, `on`, `off`, `true`, `false`, `null`, `y`, `n`, `~` in any case); otherwise JSON-escaped double-quoted, with DEL and the C1 controls (U+007F–U+009F, which YAML does not allow unescaped), U+2028 and U+2029 escaped too. Names with control characters or line separators are refused. Numbers are exact decimal text with no exponent. Output is deterministic.

Sources are in [guide.md](guide.md#sources).

**Limits.** "Rules are drafts inferred from this file only. A rule that holds here can fail on new data; review each one before you commit it." "Suggests not_null, unique, accepted values for text, and optional numeric ranges. Date ranges, relationships and freshness are outside this release." "The file tools open Parquet files up to 512 MiB holding up to 448 MiB of data uncompressed, CSV files up to 256 MiB, and JSON or NDJSON files up to 256 MiB. A larger file is refused before it is read, rather than risk running the tab out of memory."

**Privacy.** `shareInput: 'never'`. Column names, values and rules are never written to the URL or to storage.
