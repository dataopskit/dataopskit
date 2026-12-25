/**
 * Exports (issue #58): a query's full result written as a file by DuckDB inside the locked
 * engine, then read back as bytes. Pure: builds the statement and the path. engine.ts and
 * node-engine.ts run it.
 *
 * - The file is written under /user/, the only directory the lockdown allows
 *   (allowed_directories). Nothing about the lock changes; a COPY to any other path still fails
 *   with a Permission Error.
 * - The path, format and options come from this module only. The caller passes one SELECT it
 *   has already checked; it is wrapped as `COPY (\n<select>\n) TO '<path>' (<options>)`.
 * - A caller may choose a CSV delimiter and header and a Parquet codec (#15), each from a closed
 *   list that maps to fixed SQL here. Anything else is refused, so no caller text reaches COPY.
 * - The engine registers an empty in-memory buffer at the path first, so DuckDB writes into
 *   memory (USE_TMP_FILE false: no temporary file next to it), then copies the bytes out and
 *   drops the buffer.
 */
import type { QueryOptions } from '@dataopskit/core';
import { USER_DIR, sqlString } from './lockdown.ts';
import { csvValueSql } from './decimal-text.ts';
import { hasNestedHugeInt, isTopLevelHugeInt } from './type-parse.ts';

export type ExportFormat = 'csv' | 'json' | 'ndjson' | 'parquet';

export const EXPORT_FORMATS: readonly ExportFormat[] = ['csv', 'json', 'ndjson', 'parquet'];

/** CSV delimiters an export can write, as the SQL literal for each. */
const DELIMITER_SQL = { ',': `','`, ';': `';'`, '\t': `'\t'`, '|': `'|'` } as const;
/** Parquet codecs an export can write, as DuckDB names them. */
const COMPRESSION_SQL = { snappy: 'snappy', zstd: 'zstd', gzip: 'gzip', uncompressed: 'uncompressed' } as const;

export type ExportDelimiter = keyof typeof DELIMITER_SQL;
export type ExportCompression = keyof typeof COMPRESSION_SQL;

export const EXPORT_DELIMITERS = Object.keys(DELIMITER_SQL) as readonly ExportDelimiter[];
export const EXPORT_COMPRESSIONS = Object.keys(COMPRESSION_SQL) as readonly ExportCompression[];

/** How the file is written (#15). Left out, each keeps its default. */
export interface ExportFileOptions {
  /** CSV only. Default: a comma. */
  delimiter?: ExportDelimiter | undefined;
  /** CSV only. Default: true. */
  header?: boolean | undefined;
  /** Parquet only. Default: snappy. */
  compression?: ExportCompression | undefined;
}

/** exportQuery's options: a query's time limit and signal, and how the file is written. */
export type ExportQueryOptions = Omit<QueryOptions, 'maxRows'> & { file?: ExportFileOptions | undefined };

interface FormatSpec {
  extension: string;
  mime: string;
}

const SPECS: Record<ExportFormat, FormatSpec> = {
  csv: { extension: 'csv', mime: 'text/csv' },
  json: { extension: 'json', mime: 'application/json' },
  ndjson: { extension: 'ndjson', mime: 'application/x-ndjson' },
  parquet: { extension: 'parquet', mime: 'application/vnd.apache.parquet' },
};

/** The formats each file option applies to. */
const OPTION_FORMAT: Readonly<Record<keyof ExportFileOptions, ExportFormat>> = {
  delimiter: 'csv',
  header: 'csv',
  compression: 'parquet',
};

const own = <T extends object>(map: T, key: unknown): key is keyof T => typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key);

/**
 * COPY options for a format. Throws for an unknown option or value, and for an option of another
 * format, rather than write a file that ignores what was asked.
 */
export function copyOptions(format: ExportFormat, file: ExportFileOptions = {}): string {
  exportSpec(format);
  for (const [name, value] of Object.entries(file)) {
    if (value === undefined) continue;
    if (!own(OPTION_FORMAT, name)) throw new Error(`Unknown export option: ${name}`);
    if (OPTION_FORMAT[name] !== format) throw new Error(`The export option "${name}" does not apply to ${format}.`);
  }
  if (format === 'json') return 'FORMAT json, ARRAY true';
  if (format === 'ndjson') return 'FORMAT json, ARRAY false';
  if (format === 'parquet') {
    const compression = file.compression ?? 'snappy';
    if (!own(COMPRESSION_SQL, compression)) throw new Error(`Unknown Parquet compression: ${String(compression)}`);
    return `FORMAT parquet, COMPRESSION ${COMPRESSION_SQL[compression]}`;
  }
  // RFC 4180 apart from the delimiter: double quotes doubled, a header row. DuckDB writes NULL as
  // an unquoted empty field and the empty string as "", so the two stay distinct.
  const delimiter = file.delimiter ?? ',';
  const header = file.header ?? true;
  if (!own(DELIMITER_SQL, delimiter)) throw new Error(`Unknown CSV delimiter: ${JSON.stringify(delimiter)}`);
  if (typeof header !== 'boolean') throw new Error('The CSV header option must be true or false.');
  return `FORMAT csv, HEADER ${header ? 'true' : 'false'}, DELIMITER ${DELIMITER_SQL[delimiter]}, QUOTE '"', ESCAPE '"'`;
}

export function exportSpec(format: ExportFormat): Readonly<FormatSpec> {
  if (!Object.prototype.hasOwnProperty.call(SPECS, format)) throw new Error(`Unknown export format: ${String(format)}`);
  return SPECS[format];
}

/** Engine path for the n-th export. Never clashes with registered files (/user/f<n>…). */
export function exportPath(sequence: number, format: ExportFormat): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error(`Invalid export sequence: ${sequence}`);
  return `${USER_DIR}export-${sequence}.${exportSpec(format).extension}`;
}

const EXPORT_PATH = /^\/user\/export-[1-9][0-9]*\.(csv|json|ndjson|parquet)$/;

export function isExportPath(path: string): boolean {
  return EXPORT_PATH.test(path);
}

/**
 * The one statement an export runs. The SELECT goes on its own lines, so a trailing line comment
 * in it cannot swallow the closing parenthesis.
 */
export function copyStatement(select: string, path: string, format: ExportFormat, file: ExportFileOptions = {}): string {
  if (typeof select !== 'string' || select.trim() === '') throw new Error('The export needs a SELECT.');
  if (!isExportPath(path)) throw new Error(`Not an export path: ${path}`);
  return `COPY (\n${select}\n) TO ${sqlString(path)} (${copyOptions(format, file)}, USE_TMP_FILE false)`;
}

/**
 * DuckDB writes HUGEINT and UHUGEINT to Parquet as DOUBLE, which rounds them. For a Parquet
 * export, top-level HUGEINT columns become DECIMAL(38,0) instead: exact, and typed. A value that
 * does not fit makes the COPY fail rather than round. A HUGEINT nested in a LIST, STRUCT, MAP,
 * ARRAY or UNION can't be cast this way, so that export is refused. `columns` is DESCRIBE's output
 * for `select`. Returns the SELECT to write.
 */
export function parquetSelect(select: string, columns: ReadonlyArray<{ name: string; type: string }>): string {
  const nested = columns.find((c) => hasNestedHugeInt(c.type));
  if (nested) {
    throw new Error(
      `Column "${nested.name}" holds HUGEINT values inside ${nested.type}, which Parquet would round. Download CSV or JSON instead.`,
    );
  }
  const huge = columns.filter((c) => isTopLevelHugeInt(c.type));
  if (huge.length === 0) return select;
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const replace = huge.map((c) => `CAST(${quote(c.name)} AS DECIMAL(38,0)) AS ${quote(c.name)}`).join(', ');
  return `SELECT * REPLACE (${replace}) FROM (\n${select}\n)`;
}

/**
 * DuckDB writes a DECIMAL(p,p) to CSV without its leading zero (`.25`), which reads back as text.
 * For a CSV export, every column holding one, also inside a LIST, STRUCT, MAP or UNION, is written
 * through decimal-text.ts instead: `0.25`, exactly. `columns` is DESCRIBE's output for `select`.
 * Returns the SELECT to write; the header keeps the same names.
 */
export function csvSelect(select: string, columns: ReadonlyArray<{ name: string; type: string }>): string {
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const replace = columns.flatMap((c) => {
    const value = csvValueSql(quote(c.name), c.type);
    return value === null ? [] : [`${value} AS ${quote(c.name)}`];
  });
  if (replace.length === 0) return select;
  return `SELECT * REPLACE (${replace.join(', ')}) FROM (\n${select}\n)`;
}

/** DESCRIBE statement for `select` (its result has column_name and column_type). */
export function describeStatement(select: string): string {
  return `DESCRIBE SELECT * FROM (\n${select}\n)`;
}

export interface ExportedFile {
  format: ExportFormat;
  /** The file DuckDB wrote. */
  bytes: Uint8Array;
  /** Rows written, as COPY reports them. */
  rows: number;
  /** MIME type for the Blob. */
  mime: string;
  extension: string;
}

/** Reads COPY's "Count" result. */
export function copiedRows(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`COPY reported an invalid row count: ${String(value)}`);
  return n;
}

/**
 * A JSON or NDJSON export refused because a value has no JSON form. DuckDB writes a FLOAT or
 * DOUBLE NaN, Infinity or -Infinity bare (`{"r":NaN}`), which strict JSON parsers reject, so the
 * engine refuses such a file rather than save one that is not JSON. CSV and Parquet keep these
 * values. `column` is the top-level column that holds the value, or null if it can't be told.
 */
export class NonFiniteJsonError extends Error {
  readonly code = 'NONFINITE_JSON';
  readonly column: string | null;

  constructor(column: string | null, instead = 'Download CSV or Parquet instead, which keep these values, or turn them into NULL in SQL.') {
    super(`${column === null ? 'A column' : `Column "${column}"`} holds NaN or Infinity, which JSON cannot represent, so nothing was saved. ${instead}`);
    this.name = 'NonFiniteJsonError';
    this.column = column;
  }
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const OPENERS = new Set([0x7b, 0x5b]); // { [
const CLOSERS = new Set([0x7d, 0x5d]); // } ]
const N = 0x4e; // NaN
const I = 0x49; // Infinity, -Infinity
const LOWER_N = 0x6e; // null, or a lowercase nan
const LOWER_I = 0x69; // a lowercase inf

/** True at an `n` that does not start `null`. */
const notNull = (bytes: Uint8Array, at: number) =>
  bytes[at + 1] !== 0x75 || bytes[at + 2] !== 0x6c || bytes[at + 3] !== 0x6c; // "ull"

/**
 * Finds a bare NaN or Infinity in JSON or NDJSON that DuckDB wrote, at any depth (a LIST or STRUCT
 * of DOUBLE too). Outside strings, valid JSON holds no N, I or i and no n except in null, so one
 * pass over the bytes is exact: no false positives from text such as "NaN". Lowercase nan and inf
 * are caught too, in case a DuckDB build ever writes them.
 * Returns undefined when the file is clean, else the top-level key of the row that holds the value.
 */
export function nonFiniteJsonColumn(bytes: Uint8Array): { column: string | null } | undefined {
  let depth = 0;
  let rowDepth = -1; // the depth inside a row object: 1 for NDJSON, 2 inside a JSON array
  let stringStart = -1;
  let lastString: [number, number] | null = null; // the last string closed at rowDepth
  let key: [number, number] | null = null; // the current top-level key
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    if (stringStart >= 0) {
      if (b === BACKSLASH) i += 1;
      else if (b === QUOTE) {
        if (depth === rowDepth) lastString = [stringStart, i + 1];
        stringStart = -1;
      }
      continue;
    }
    if (b === QUOTE) stringStart = i;
    else if (OPENERS.has(b)) {
      depth += 1;
      if (b === 0x7b && rowDepth < 0) rowDepth = depth;
    } else if (CLOSERS.has(b)) depth -= 1;
    else if (b === COLON && depth === rowDepth) key = lastString;
    else if (b === N || b === I || b === LOWER_I || (b === LOWER_N && notNull(bytes, i))) {
      if (!key) return { column: null };
      try {
        return { column: JSON.parse(new TextDecoder().decode(bytes.subarray(key[0], key[1]))) as string };
      } catch {
        return { column: null };
      }
    }
  }
  return undefined;
}

/** Throws NonFiniteJsonError if a JSON or NDJSON export holds NaN or Infinity. */
export function assertFiniteJson(format: ExportFormat, bytes: Uint8Array): void {
  if (format !== 'json' && format !== 'ndjson') return;
  const found = nonFiniteJsonColumn(bytes);
  if (found) throw new NonFiniteJsonError(found.column);
}
