/**
 * Shared SQL IN (...) and VALUES list generator owned by DAT-21 (reused by DAT-20).
 * Pure TypeScript, zero DOM access.
 *
 * Quoting and limit rules verified against official database documentation:
 * - PostgreSQL: standard_conforming_strings=on; single quote doubled (''), backslash is literal;
 *   character types and string constants cannot contain NUL (0x00) bytes
 *   (https://www.postgresql.org/docs/current/datatype-character.html,
 *    https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-STRINGS).
 * - DuckDB: single quote doubled (''), backslash is literal.
 * - Snowflake: backslash is an escape character in single-quoted strings (\\ and '' or \').
 * - Databricks SQL: backslash is an escape character (\\ and \'; '' does NOT escape a quote).
 * - BigQuery: backslash is an escape character (\\ and \'; '' does NOT escape a quote);
 *   no VALUES table clause in FROM — uses UNNEST([...]) as the documented equivalent.
 */
import type { Diagnostic } from '@dataopskit/core';

export const SQL_LIST_DIALECTS = ['snowflake', 'databricks', 'bigquery', 'postgres', 'duckdb'] as const;
export type SqlListDialect = (typeof SQL_LIST_DIALECTS)[number];

export const SQL_LIST_DIALECT_LABELS: Readonly<Record<SqlListDialect, string>> = {
  snowflake: 'Snowflake',
  databricks: 'Databricks SQL',
  bigquery: 'BigQuery',
  postgres: 'PostgreSQL',
  duckdb: 'DuckDB',
};

export const SQL_LIST_FORMATS = ['in', 'values'] as const;
export type SqlListFormat = (typeof SQL_LIST_FORMATS)[number];

export const SQL_VALUE_TYPES = ['auto', 'text', 'number'] as const;
export type SqlValueType = (typeof SQL_VALUE_TYPES)[number];

export interface SqlListOptions {
  dialect: SqlListDialect;
  format: SqlListFormat;
  valueType: SqlValueType;
  deduplicate: boolean;
  skipNullLiterals: boolean;
  /** Optional key function for deduplication (defaults to exact raw string). */
  dedupKey?: (value: string) => string;
}

export interface SqlListResult {
  sql: string;
  resolvedType: 'text' | 'number';
  leadingZeroForcedText: boolean;
  itemCount: number;
  skippedBlanks: number;
  skippedNulls: number;
  skippedNonNumeric: number;
  removedDuplicates: number;
  diagnostics: Diagnostic[];
}

/** Snowflake documents a hard cap of 200,000 expressions in an IN list. */
export const SNOWFLAKE_IN_LIMIT = 200_000;
/** Operational warning threshold for dialects without a fixed documented IN element limit. */
export const LONG_IN_LIST_THRESHOLD = 10_000;
/** BigQuery documents a 1 MB unresolved query length limit; warn past 500 KB of generated SQL. */
export const BIGQUERY_SQL_WARN_BYTES = 500 * 1024;

const LEADING_ZERO_RE = /^-?0\d/;
const PLAIN_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const INT64_MIN = -9223372036854775808n;
const INT64_MAX = 9223372036854775807n;

export function isLeadingZeroNumber(value: string): boolean {
  return LEADING_ZERO_RE.test(value);
}

export function isSqlNumericLiteral(value: string): boolean {
  if (!PLAIN_NUMBER_RE.test(value)) return false;
  if (!value.includes('.')) {
    try {
      const bi = BigInt(value);
      return bi >= INT64_MIN && bi <= INT64_MAX;
    } catch {
      return false;
    }
  }
  return Number.isFinite(Number(value));
}

/**
 * Quotes a single SQL string literal according to the target database's lexical rules.
 * - PostgreSQL & DuckDB: standard SQL strings (double single quotes, keep backslash literal).
 * - Snowflake: escape backslashes (\\), double single quotes (''), escape control newlines/tabs.
 * - Databricks SQL & BigQuery: backslash-escape backslashes (\\), single quotes (\'), and control chars.
 */
export function quoteSqlString(dialect: SqlListDialect, value: string): string {
  if (dialect === 'postgres' || dialect === 'duckdb') {
    return `'${value.replace(/'/g, "''")}'`;
  }
  const escapedBackslashes = value
    .replace(/\\/g, '\\\\')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  if (dialect === 'snowflake') {
    return `'${escapedBackslashes.replace(/'/g, "''")}'`;
  }
  // Databricks SQL and BigQuery require \' (doubling '' is NOT an escape inside single quotes).
  return `'${escapedBackslashes.replace(/'/g, "\\'")}'`;
}

/**
 * Warns when string values contain NUL (U+0000) characters without altering them.
 * PostgreSQL character types and string literals reject NUL bytes
 * (https://www.postgresql.org/docs/current/datatype-character.html,
 *  https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-STRINGS).
 */
export function nulWarning(values: readonly string[]): Diagnostic | null {
  let nulCount = 0;
  for (const v of values) {
    if (v.includes('\0')) nulCount++;
  }
  if (nulCount === 0) return null;
  return {
    level: 'warning',
    code: 'NUL_CHARACTERS',
    message: `${nulCount} ${nulCount === 1 ? 'value contains' : 'values contain'} a NUL (U+0000) character. Values were kept unchanged; PostgreSQL text types and string literals reject NUL bytes.`,
  };
}

export function buildSqlList(rawValues: readonly string[], options: SqlListOptions): SqlListResult {
  const diagnostics: Diagnostic[] = [];
  let skippedBlanks = 0;
  let skippedNulls = 0;
  let skippedNonNumeric = 0;
  let removedDuplicates = 0;

  const filtered: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawValues) {
    if (raw.trim() === '') {
      skippedBlanks++;
      continue;
    }
    if (options.skipNullLiterals && raw.trim().toLowerCase() === 'null') {
      skippedNulls++;
      continue;
    }
    if (options.deduplicate) {
      const key = options.dedupKey ? options.dedupKey(raw) : raw;
      if (seen.has(key)) {
        removedDuplicates++;
        continue;
      }
      seen.add(key);
    }
    filtered.push(raw);
  }

  let leadingZeroForcedText = false;
  let resolvedType: 'text' | 'number';

  if (options.valueType === 'text') {
    resolvedType = 'text';
  } else if (options.valueType === 'number') {
    resolvedType = 'number';
  } else {
    // Auto: numeric only when every item is a plain number with no leading zeros.
    const hasLeadingZero = filtered.some((v) => isLeadingZeroNumber(v.trim()));
    if (hasLeadingZero) {
      leadingZeroForcedText = true;
      resolvedType = 'text';
    } else if (filtered.length > 0 && filtered.every((v) => isSqlNumericLiteral(v.trim()))) {
      resolvedType = 'number';
    } else {
      resolvedType = 'text';
    }
  }

  const literals: string[] = [];
  if (resolvedType === 'number') {
    for (const v of filtered) {
      const trimmed = v.trim();
      if (!isSqlNumericLiteral(trimmed)) {
        skippedNonNumeric++;
        continue;
      }
      literals.push(trimmed);
    }
  } else {
    for (const v of filtered) {
      literals.push(quoteSqlString(options.dialect, v));
    }
    const nul = nulWarning(filtered);
    if (nul) diagnostics.push(nul);
  }

  if (skippedNulls > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'NULLS_SKIPPED',
      message: `Skipped ${skippedNulls} NULL ${skippedNulls === 1 ? 'value' : 'values'}. A NULL inside NOT IN (...) prevents a WHERE filter from matching any rows.`,
    });
  }
  if (skippedNonNumeric > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'NON_NUMERIC_SKIPPED',
      message: `Skipped ${skippedNonNumeric} non-numeric ${skippedNonNumeric === 1 ? 'value' : 'values'} while Number mode is active. Switch to Text or Auto to include them.`,
    });
  }
  if (leadingZeroForcedText) {
    diagnostics.push({
      level: 'info',
      code: 'LEADING_ZERO_TEXT',
      message: 'Detected leading zeros (such as 007), so Auto kept values as quoted text to preserve them.',
    });
  }

  if (literals.length === 0) {
    return {
      sql: '-- No values to emit.',
      resolvedType,
      leadingZeroForcedText,
      itemCount: 0,
      skippedBlanks,
      skippedNulls,
      skippedNonNumeric,
      removedDuplicates,
      diagnostics,
    };
  }

  let sql: string;
  if (options.format === 'in') {
    const body =
      literals.length <= 8
        ? literals.join(', ')
        : `\n  ${literals.join(',\n  ')}\n`;
    sql = `IN (${body})`;
  } else if (options.dialect === 'bigquery') {
    diagnostics.push({
      level: 'info',
      code: 'BIGQUERY_UNNEST',
      message: 'BigQuery does not support standalone VALUES (...) as a table in FROM; emitted UNNEST([...]) instead.',
    });
    const body =
      literals.length <= 8
        ? literals.join(', ')
        : `\n  ${literals.join(',\n  ')}\n`;
    sql = `SELECT v\nFROM UNNEST([${body}]) AS v`;
  } else if (options.dialect === 'databricks') {
    const rows = literals.map((lit) => `  (${lit})`).join(',\n');
    sql = `SELECT v\nFROM VALUES\n${rows}\nAS t(v)`;
  } else {
    // PostgreSQL, DuckDB, Snowflake all support FROM (VALUES (...)) AS t(v).
    const rows = literals.map((lit) => `  (${lit})`).join(',\n');
    sql = `SELECT v\nFROM (\n  VALUES\n${rows}\n) AS t(v)`;
  }

  // Per-dialect long-list warnings.
  if (options.format === 'in') {
    if (options.dialect === 'snowflake' && literals.length > SNOWFLAKE_IN_LIMIT) {
      diagnostics.push({
        level: 'warning',
        code: 'IN_LIST_LIMIT_EXCEEDED',
        message: `Snowflake documents a limit of ${SNOWFLAKE_IN_LIMIT.toLocaleString('en-US')} expressions in an IN list (this list has ${literals.length.toLocaleString('en-US')}). Load the values into a temporary table and JOIN instead.`,
      });
    } else if (options.dialect === 'bigquery') {
      const bytes = new TextEncoder().encode(sql).byteLength;
      if (bytes > BIGQUERY_SQL_WARN_BYTES || literals.length > LONG_IN_LIST_THRESHOLD) {
        diagnostics.push({
          level: 'warning',
          code: 'LONG_IN_LIST',
          message: `BigQuery limits unresolved queries to 1 MB (this list has ${literals.length.toLocaleString('en-US')} values, ${(bytes / 1024).toFixed(0)} KiB). Consider UNNEST with a query parameter or a temporary table.`,
        });
      }
    } else if (literals.length > LONG_IN_LIST_THRESHOLD) {
      diagnostics.push({
        level: 'warning',
        code: 'LONG_IN_LIST',
        message: `This IN list has ${literals.length.toLocaleString('en-US')} values. For very large lists in ${SQL_LIST_DIALECT_LABELS[options.dialect]}, load into a temporary table or VALUES join for better plans.`,
      });
    }
  }

  return {
    sql,
    resolvedType,
    leadingZeroForcedText,
    itemCount: literals.length,
    skippedBlanks,
    skippedNulls,
    skippedNonNumeric,
    removedDuplicates,
    diagnostics,
  };
}
