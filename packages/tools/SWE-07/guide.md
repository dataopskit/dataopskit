## What this tool checks

Choose or drop a UTF-8 file up to 1 MiB, or paste the document. For files over 64 KiB, select Convert.

Config files such as `dbt_project.yml`, `databricks.yml`, Airflow DAG configs, Kubernetes manifests, and `pyproject.toml` move constantly between YAML, JSON, and TOML. Silent data loss during conversion is easy to miss — comments vanish, YAML anchors flatten, large numeric IDs get rounded, or unquoted words like `on` and `NO` behave differently across parsers.

This converter runs entirely in your browser tab using pinned, bundled parsers ([`yaml`](https://eemeli.org/yaml/) for YAML 1.2 Core Schema, [`smol-toml`](https://github.com/squirrelchat/smol-toml) for TOML 1.0, and an exact-integer RFC 8259 JSON reader/writer). Nothing leaves your machine and share links are disabled.

## What each conversion can lose (and how it is flagged)

Every lossy behavior is reported directly inside the result panel, not buried in documentation:

- **Broken JSON read as YAML (`JSON_READ_AS_YAML`)**: YAML accepts most text that is nearly JSON, and can change what it means. With **Auto-detect**, `{"a": tru}` becomes the text `"tru"`, `007` becomes `7`, and a `//` comment becomes part of the next key. The tool still converts it, but shows where the JSON is invalid and says it used YAML. Choose **JSON (strict)** to refuse such input, or **YAML (1.2 Core)** if you meant YAML. Ordinary YAML such as `{a: 1}` gets no warning, and neither does a list that starts with a bare word, such as `[tru, 1]`, because it could be either.
- **Comments (`COMMENTS_DROPPED`)**: YAML and TOML `#` comments are stripped during conversion, and RFC 8259 JSON has no comment syntax.
- **YAML anchors & aliases (`ANCHORS_EXPANDED`)**: `&anchor` and `*alias` references are expanded in place. Editing one copy in the output will not update the other.
- **Non-string YAML keys (`NON_STRING_KEYS`)**: Numeric, boolean, or `null` YAML keys (such as `200: ok` or `true: enabled`) are converted to strings because JSON objects and TOML tables only allow string keys.
- **YAML 1.1 booleans (`YAML_11_BOOLEANS`)**: Under the [YAML 1.2 Core Schema](https://yaml.org/spec/1.2.2/#103-core-schema), unquoted `yes`, `no`, `on`, and `off` are plain strings, while YAML 1.1 parsers such as PyYAML (used by Airflow and dbt) parse them as booleans ([YAML 1.1 Boolean spec](https://yaml.org/type/bool.html)). This tool keeps them as text, warns whenever they appear unquoted in YAML input, and quotes them when writing YAML output.
- **YAML 1.1 dates and numbers (`YAML_11_TYPES`)**: PyYAML also reads unquoted `2024-01-01` as a date, `12:30:45` as `45045` (base 60), and `1_000` and `0b101` as numbers ([YAML 1.1 int spec](https://yaml.org/type/int.html), [timestamp spec](https://yaml.org/type/timestamp.html)). They are text in YAML 1.2, so YAML output quotes them, as values and as keys. If they were unquoted in YAML input, a warning gives the first line, because a YAML 1.1 reader will now get text. Remove the quotes if you want the date or number.
- **Large integers above 2^53 (`LARGE_INTEGER_JSON`)**: All three readers store integers as exact `BigInt` values so 19-digit IDs (such as Snowflake/Twitter IDs) are never rounded through IEEE-754 `Number`. When writing JSON, digits stay exact in the output text, and a warning flags that standard `JSON.parse` implementations (which use IEEE-754 double precision per [RFC 8259 §6](https://datatracker.ietf.org/doc/html/rfc8259#section-6)) will round them.
- **Long decimals (`LONG_DECIMAL` / `TOML_FLOAT_ROUNDED`)**: A 64-bit float holds about 17 significant digits, and a limited range of exponents. JSON and YAML set no such limit, so a decimal like `9007199254740993.0` or `1e-400` keeps every digit in JSON and YAML output, with a warning that readers such as `JSON.parse` and PyYAML may change it. [TOML 1.0 floats](https://toml.io/en/v1.0.0#float) should be 64-bit, so converting to or from TOML rounds such a number, and the warning shows both values: `9007199254740993.0 → 9007199254740992.0`. To keep every digit in TOML, write the value as a string.
- **TOML dates and times (`TOML_DATES_TO_STRINGS` / `TOML_FRACTIONAL_SECONDS_TRUNCATED`)**: [TOML 1.0](https://toml.io/en/v1.0.0) has native offset date-times, local date-times, local dates, and local times. Converting them to JSON or YAML 1.2 Core Schema turns them into ISO 8601 strings; sub-millisecond fractional seconds (4+ digits) are truncated to milliseconds (3 digits) by JavaScript `Date` and flagged with `TOML_FRACTIONAL_SECONDS_TRUNCATED` even on TOML → TOML output.
- **Multi-document YAML (`MULTI_DOC_WRAPPED` / `MULTI_DOC_TOML_UNSUPPORTED`)**: Streams separated by `---` are wrapped into a top-level JSON array when converting to JSON, and rejected with an explicit error when converting to TOML.

## Rejected inputs

- **Duplicate keys (`DUPLICATE_KEY`)**: Rejected in YAML, JSON, and TOML with exact line and column numbers.
- **TOML `null` values (`TOML_NULL_UNSUPPORTED`)**: TOML 1.0 has no `null` type, so any `null` value (object property or array element) is rejected with its path rather than silently omitted.
- **Non-table TOML roots (`TOML_ROOT_TABLE_REQUIRED`)**: Arrays, strings, numbers, and `null` at the root cannot be written directly as a TOML document.
- **Custom YAML tags (`UNSUPPORTED_YAML_TAG`)**: Only YAML 1.2 Core Schema data types are permitted — tags such as `!!python/object` or custom `!tags` are rejected.
- **Excessive alias expansion (`ALIAS_LIMIT` / `EXPANSION_LIMIT`)**: Expansion is capped at 100 aliases, 200,000 values and 8 MiB of repeated text to block exponential "billion laughs" payloads.
- **Output over 8 MiB (`OUTPUT_LIMIT`)**: A small file can grow a lot. Every nested level indents its lines further, aliases are written out in full, and TOML repeats the full path of every nested table. Convert a smaller part of the file.
