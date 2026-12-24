/**
 * DAT-03 · Local file viewer: the Data Studio import contract (spec.md). DAT-01, SQL-07 and
 * SQL-04 import through this module too, so they see the same relation and diagnostics.
 *
 * Pure TypeScript with no DOM: the engine arrives as a QueryEngine (D-016). In the browser it is
 * the locked DuckDB-WASM worker; in Vitest it is the same DuckDB in Node.
 *
 * Flow: size cap → format → (CSV/JSON) scan the bytes → register the file at a generated
 * /user/ path → read it with every import choice explicit into the table "input" → check the
 * engine's row count against the scan → (Parquet) read its metadata.
 *
 * prepareImport is everything before the engine. The browser runs it first, with the scan in a
 * worker (scan-client.ts), and passes the result to importFile; Node calls importFile alone.
 */
import type { Diagnostic, QueryEngine, QueryResult, RegisteredFile } from '@dataopskit/core';
import { DELIMITER_NAMES, type Delimiter } from './csv.ts';
import type { JsonScan, JsonShape } from './json.ts';
import { cancelled, scanInProcess, type Scanner, type ScanSource } from './scan.ts';
import { baseName, displayType, duckSql, parseDuckType, quoteIdent, scalar, sqlString, struct, type TypeNode } from './types.ts';

export { DELIMITERS, DELIMITER_NAMES, type Delimiter } from './csv.ts';

const MiB = 1024 * 1024;

/**
 * Per-format product limits, checked before parsing (D-011, D-015), set from measurements in
 * Chrome, Firefox and WebKit (issue #57, spec.md "Size limits"). A file past its limit is refused
 * before it is read, rather than risk the tab running out of memory.
 * - CSV and JSON: 500 MiB opened in all three, but WebKit's tab grew by about 4.8 GB; and past about
 *   512 MiB Chrome can't decode the text at all. Half of what worked leaves room on smaller machines.
 * - Parquet: the engine holds every record in its 1 GB of memory; 555 MiB of data uncompressed
 *   opened everywhere and 694 MiB did not, so PARQUET_DATA_LIMIT is the real gate.
 */
export const FILE_LIMITS: Readonly<Record<FileKind, number>> = {
  Parquet: 512 * MiB,
  CSV: 256 * MiB,
  JSON: 256 * MiB,
};
/** The largest of FILE_LIMITS: the Data Studio tools' maxInputBytes. */
export const MAX_FILE_BYTES = Math.max(...Object.values(FILE_LIMITS));
/**
 * The longest single CSV record or JSON object the engine is told to accept. A file never needs
 * more than its own size, and DuckDB sizes its read buffers from these settings.
 */
export const MAX_RECORD_BYTES = 25 * MiB;
/**
 * DuckDB's CSV read buffer. Left alone, it is 16 × max_line_size: 400 MiB for MAX_RECORD_BYTES,
 * which alone ran a 500 MiB CSV out of the engine's memory (measured, issue #57).
 */
export const CSV_BUFFER_BYTES = 32 * MiB;
/**
 * Parquet is compressed, and the engine holds every record in memory, so a Parquet file is also
 * limited by the size of its data uncompressed, read from its footer before any record is (issue #57).
 */
export const PARQUET_DATA_LIMIT = 448 * MiB;
/** Text files a panel claims instead of importing (SQL-04's .sql) are small; larger ones are refused. */
export const MAX_CLAIMED_BYTES = 1024 * 1024;
/** The preview shows the first 100 records, or fewer for a file with more than 100 columns (PREVIEW_CELLS). */
export const PREVIEW_ROWS = 100;
/**
 * The most values the preview draws. Each value is two page elements: 100 records of a 600-column
 * file made about 127,000, which stopped the page for about 0.4 s as they were drawn and made every
 * theme change after that take 0.13 s. 10,000 keeps 100 records up to 100 columns, drawn in under
 * 70 ms on the same machine. A wider file shows fewer records, always at least one.
 */
export const PREVIEW_CELLS = 10_000;

/**
 * How many of `rows` rows a table of `columns` columns can draw within `cells` values: all of them
 * if they fit, otherwise as many whole rows as fit, and always at least one.
 */
export function rowsWithinCells(columns: number, rows: number, cells: number): number {
  if (rows <= 0) return 0;
  return Math.max(1, Math.min(rows, Math.floor(cells / Math.max(1, columns))));
}

/** How many records the preview of a file with `columns` columns shows: PREVIEW_ROWS up to 100 columns. */
export function previewLimit(columns: number): number {
  return rowsWithinCells(columns, PREVIEW_ROWS, PREVIEW_CELLS);
}
/** Every Data Studio tool queries the imported file as this relation: a view of ROWS_SQL. */
export const INPUT_RELATION = 'input';
export const INPUT_SQL = quoteIdent(INPUT_RELATION);
/**
 * The materialized records plus a source ordinal (WITH ORDINALITY), for file-order work such as
 * the preview and first-occurrence ties. Not DuckDB's rowid: a user column named rowid hides it.
 * "input" leaves the ordinal out, so queries see exactly the file's columns.
 */
export const ROWS_SQL = quoteIdent('__dok_rows');

/**
 * Relation names a caller may import under instead of "input" (ImportOptions.relation): lower-case
 * words, so the name is safe and unambiguous in SQL. DAT-07 imports two files as "left" and "right".
 */
const RELATION_NAME = /^[a-z][a-z0-9_]{0,30}$/;

/** The relation a table was imported as: "input" unless the import named another. */
export function relationName(table: Pick<ImportedTable, 'relation'>): string {
  return table.relation ?? INPUT_RELATION;
}

/** The view a table's tools query, quoted: INPUT_SQL for "input". */
export function relationSql(table: Pick<ImportedTable, 'relation'>): string {
  return quoteIdent(relationName(table));
}

/** The materialized records behind a table's view, quoted: ROWS_SQL for "input", "__dok_rows_<name>" otherwise. */
export function rowsSql(table: Pick<ImportedTable, 'relation'>): string {
  const name = relationName(table);
  return name === INPUT_RELATION ? ROWS_SQL : quoteIdent(`__dok_rows_${name}`);
}

/** An ordinal column name that no user column uses (DuckDB matches names case-insensitively). */
export function ordinalColumn(columns: readonly { name: string }[]): string {
  const taken = new Set(columns.map((c) => c.name.toLowerCase()));
  let name = '__dok_ord';
  while (taken.has(name)) name += '_';
  return name;
}
/** Generous: the largest file allowed reads in well under this in every measured browser. */
const IMPORT_TIMEOUT_MS = 10 * 60_000;

export type DataDiagnosticCode =
  | 'RAGGED_ROW'
  | 'EMPTY_TABLE'
  | 'AMBIGUOUS_DIALECT'
  | 'INVALID_FORMAT'
  | 'INCOMPATIBLE_TYPES'
  | 'FILE_LIMIT'
  | 'READER_UNAVAILABLE'
  | 'HEADER_RENAMED'
  | 'BLANK_LINES_SKIPPED'
  | 'DATA_IN_HEADER'
  | 'PIPE_SEPARATED'
  | 'TYPE_OVERRIDE'
  | 'CANCELLED'
  | 'TIME_LIMIT'
  | 'MEMORY_LIMIT'
  | 'ENGINE_ERROR';

export interface DataDiagnostic extends Diagnostic {
  /** RAGGED_ROW: the 1-based data record (the header is not counted) and the widths. */
  record?: number;
  expected?: number;
  actual?: number;
  /**
   * Links to DAT-19, the CSV File Load Doctor: for a CSV file that won't import, it can show why and
   * repair it (#12); for a pipe-separated one, it can save it with commas (#132).
   */
  doctor?: boolean;
}

/** DAT-19's page. A path, not an import, so DAT-03 doesn't depend on DAT-19; DAT-19's tests check it. */
export const FILE_LOAD_DOCTOR_PATH = '/tools/csv-file-load-doctor/';

export interface CsvFormat {
  kind: 'CSV';
  delimiter: Delimiter;
  quote: '"';
  bom: boolean;
}

export interface JsonFormat {
  kind: 'JSON';
  shape: JsonShape;
}

export interface ParquetFormat {
  kind: 'Parquet';
  /** Rows in each row group. */
  rowGroups: number[];
  /** One codec when every leaf of every group uses it; otherwise one leaf → codec map per group. */
  compression: string | Array<Record<string, string>>;
  created_by: string | null;
  /** The file's key/value metadata, except Arrow's own serialized schema. */
  metadata: Record<string, string>;
}

export type FileFormat = CsvFormat | JsonFormat | ParquetFormat;

export interface Column {
  name: string;
  type: TypeNode;
  /** Parquet REQUIRED fields only. CSV and JSON never declare a column required. */
  required: boolean;
  /**
   * CSV only: the type inferred from the values, and every type they allow (spec.md, "CSV types"),
   * ending with VARCHAR. The Preview offers these as overrides; `type` is the one in use.
   */
  inferred?: string;
  choices?: string[];
}

export interface ImportedTable {
  file: RegisteredFile;
  /** Present for an active Studio dataset. Closing it prevents late materialization. */
  sessionSignal?: AbortSignal;
  format: FileFormat;
  columns: Column[];
  /** True when the file declares its schema (Parquet); CSV and JSON schemas are inferred. */
  declared: boolean;
  /** SQL that reads the registered file, with every import choice explicit. */
  source: string;
  /** The column of ROWS_SQL that numbers records in file order, from 1 (see ordinalColumn). */
  ordinal: string;
  rowCount: number;
  /**
   * The relation this table was imported as, when the import named one (ImportOptions.relation).
   * Absent means "input", over ROWS_SQL; see relationSql and rowsSql.
   */
  relation?: string;
  /**
   * What the engine holds the records from: the file's size for CSV and JSON, and the data
   * uncompressed for Parquet (from its footer). DAT-07 limits the sum over two files.
   */
  dataBytes?: number;
  /** Where DuckDB's JSON reader rounded a number (the PRECISION_LOSS warning). Absent when it didn't. */
  rounded?: JsonScan['rounded'];
  /** Informational and warning diagnostics: EMPTY_TABLE, DATA_IN_HEADER, PIPE_SEPARATED, HEADER_RENAMED, BLANK_LINES_SKIPPED, TYPE_OVERRIDE, NUMBER_OUT_OF_RANGE, PRECISION_LOSS. */
  diagnostics: DataDiagnostic[];
}

export type ImportOutcome = { ok: true; table: ImportedTable } | { ok: false; diagnostics: DataDiagnostic[] };

export interface InputFile {
  name: string;
  /** The whole file in memory: Node, the CLI, the tests and the built-in samples. */
  bytes?: Uint8Array;
  /**
   * The picked or dropped File, registered read-only. The browser passes only this, so the page
   * never holds the whole file (issue #57): the format check reads its first and last bytes, the
   * CSV/JSON scan reads it in its worker, and the engine reads it in place.
   */
  file?: File;
}

/** The input's size in bytes. */
export function inputSize(input: InputFile): number {
  return input.bytes ? input.bytes.byteLength : (input.file?.size ?? 0);
}

/** What the format check reads: the first bytes, the last four and the size. */
export interface FileSample {
  head: Uint8Array;
  tail: Uint8Array;
  size: number;
}

/** detectFormat reads this much of the start of a file. */
export const SAMPLE_BYTES = 64 * 1024;

function sampleBytes(bytes: Uint8Array): FileSample {
  return { head: bytes.subarray(0, SAMPLE_BYTES), tail: bytes.subarray(Math.max(0, bytes.length - 4)), size: bytes.length };
}

/** Reads only the start and the end of the input, never the whole file. */
export async function sampleInput(input: InputFile): Promise<FileSample> {
  if (input.bytes) return sampleBytes(input.bytes);
  const file = input.file;
  if (!file) throw new TypeError('There is no file to read.');
  const [head, tail] = await Promise.all([
    file.slice(0, SAMPLE_BYTES).arrayBuffer(),
    file.slice(Math.max(0, file.size - 4)).arrayBuffer(),
  ]);
  return { head: new Uint8Array(head), tail: new Uint8Array(tail), size: file.size };
}

/** "612.3 MiB", "1.5 GiB": sizes in the limit messages. */
export function formatSize(bytes: number): string {
  if (bytes >= 1024 * MiB) return `${(bytes / 1024 / MiB).toFixed(1)} GiB`;
  return `${(bytes / MiB).toFixed(1)} MiB`;
}

/** A limit as people say it: "512 MiB", "1 GiB". */
export function formatLimit(bytes: number): string {
  if (bytes >= 1024 * MiB && bytes % (1024 * MiB) === 0) return `${bytes / 1024 / MiB} GiB`;
  if (bytes >= MiB) return `${Math.round(bytes / MiB)} MiB`;
  return bytes >= 1024 ? `${Math.round(bytes / 1024)} KiB` : `${bytes} bytes`;
}

/** "Parquet up to 512 MiB, CSV up to 256 MiB and JSON or NDJSON up to 256 MiB" */
export function describeLimits(): string {
  return `Parquet up to ${formatLimit(FILE_LIMITS.Parquet)}, CSV up to ${formatLimit(FILE_LIMITS.CSV)} and JSON or NDJSON up to ${formatLimit(FILE_LIMITS.JSON)}`;
}

/**
 * The size limits as every Data Studio tool's Limits box states them (each spec.md quotes it verbatim;
 * limits.test.ts checks them).
 */
export const STUDIO_SIZE_LIMITS = `The file tools open Parquet files up to ${formatLimit(FILE_LIMITS.Parquet)} holding up to ${formatLimit(PARQUET_DATA_LIMIT)} of data uncompressed, CSV files up to ${formatLimit(FILE_LIMITS.CSV)}, and JSON or NDJSON files up to ${formatLimit(FILE_LIMITS.JSON)}. A larger file is refused before it is read, rather than risk running the tab out of memory.`;

/** The FILE_LIMIT diagnostic for a file of `size` bytes, by format when it is known. */
export function fileLimitDiagnostic(size: number, kind?: FileKind): DataDiagnostic {
  const what = kind === 'JSON' ? 'JSON and NDJSON files' : kind ? `${kind} files` : 'Files';
  const limit = formatLimit(kind ? FILE_LIMITS[kind] : MAX_FILE_BYTES);
  return error(
    'FILE_LIMIT',
    `The file is ${formatSize(size)}. ${what} over ${limit} are not read, rather than risk running this tab out of memory. The file tools read ${describeLimits()}.`,
  );
}

export interface ImportOptions {
  /** An explicit CSV delimiter; 'auto' (the default) detects it from the header. */
  delimiter?: Delimiter | 'auto';
  /**
   * CSV only: column name → type, replacing the inferred type. Each must be one of the column's
   * `choices`; anything else stops the import with INCOMPATIBLE_TYPES.
   */
  columnTypes?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  /** Parquet only: the most uncompressed data to read. Defaults to PARQUET_DATA_LIMIT; tests lower it. */
  parquetDataLimit?: number;
  /**
   * importFile only: the relation to import as, instead of "input" (see RELATION_NAME). The
   * records go to rowsSql({ relation }). Data Studio leaves it out.
   */
  relation?: string;
}

/** The engine features Data Studio uses beyond QueryEngine, when the engine has them. */
type StudioEngine = QueryEngine & { removeFile?(path: string): Promise<void> };

const error = (code: DataDiagnosticCode, message: string, extra: Partial<DataDiagnostic> = {}): DataDiagnostic => ({
  level: 'error',
  code,
  message,
  ...extra,
});

/**
 * Owns a page's engine for its lifetime (#5). The page hands over each engine it creates with
 * `adopt`; `close` (on unmount) closes it, even one still booting, so its worker, WASM memory and
 * the file bytes registered in it go with the page. An engine created after the page has gone is
 * closed at once and `adopt` returns false. Engines without close() (test fakes) are skipped.
 */
export function engineOwner() {
  let owned: unknown = null;
  let gone = false;
  const closeOne = (engine: unknown) => {
    const close = (engine as { close?: () => unknown } | null)?.close;
    if (typeof close !== 'function') return;
    try {
      void Promise.resolve(close.call(engine)).catch(() => undefined);
    } catch {
      // Closing is best effort: the page is going away.
    }
  };
  return {
    adopt(engine: unknown): boolean {
      if (gone) {
        closeOne(engine);
        return false;
      }
      if (owned !== engine) closeOne(owned);
      owned = engine;
      return true;
    },
    /** Called when the page mounts (again, under React's StrictMode). */
    open(): void {
      gone = false;
    },
    close(): void {
      gone = true;
      closeOne(owned);
      owned = null;
    },
  };
}

/**
 * The text of a file a panel claims (SQL-04's .sql), decoded as strict UTF-8 (#5). `File.text()`
 * would replace every invalid byte with U+FFFD, so a UTF-16 or Windows-1252 file would open as
 * garbled SQL; here it is refused with a reason instead. A UTF-8 byte order mark is dropped.
 */
export function claimedFileText(
  name: string,
  bytes: Uint8Array,
): { ok: true; text: string } | { ok: false; diagnostic: DataDiagnostic } {
  const utf16 =
    bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
  if (utf16) {
    return {
      ok: false,
      diagnostic: error('INVALID_FORMAT', `${name} is UTF-16 text, which this page doesn't read. Save it as UTF-8 and open it again.`),
    };
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return {
      ok: false,
      diagnostic: error(
        'INVALID_FORMAT',
        `${name} is not UTF-8 text, so it was not opened. Save it as UTF-8 and open it again.`,
      ),
    };
  }
}

/** True for raw bytes, from this window or another (a worker's Uint8Array fails instanceof). */
const isBytes = (value: unknown): value is Uint8Array =>
  Object.prototype.toString.call(value) === '[object Uint8Array]';

/**
 * DuckDB's text form of a BLOB: printable ASCII as is, everything else as \xHH. The engine
 * already returns BLOBs this way; this covers raw bytes that reach a cell any other way.
 */
export function blobText(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) {
    const printable = b >= 32 && b <= 126 && b !== 0x5c && b !== 0x27 && b !== 0x22;
    out += printable ? String.fromCharCode(b) : `\\x${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** Types the engine returns as decimal strings, because a JavaScript number can't hold every value. */
const EXACT_NUMBER_TYPES: ReadonlySet<string> = new Set(['BIGINT', 'UBIGINT', 'HUGEINT', 'UHUGEINT', 'DECIMAL']);
const PLAIN_NUMBER = /^-?\d+(\.\d+)?$/;

/**
 * A nested value as JSON text, written by its column type (#133). The engine returns a nested
 * BIGINT and a nested VARCHAR "1" as the same string, so only the type can tell them apart: exact
 * numbers are written as their own digits, unquoted, and never pass through a JavaScript number.
 */
function nestedText(value: unknown, type: TypeNode | undefined): string {
  if (value === null || value === undefined) return 'null';
  if (isBytes(value)) return JSON.stringify(blobText(value));
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) {
    const element = elementType(type);
    return `[${value.map((item) => nestedText(item, element)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const fields = type?.kind === 'struct' ? new Map(type.fields.map((f) => [f.name, f.type])) : undefined;
    return `{${Object.entries(value)
      .map(([name, inner]) => `${JSON.stringify(name)}:${nestedText(inner, fields?.get(name))}`)
      .join(',')}}`;
  }
  if (typeof value === 'string' && type?.kind === 'scalar' && EXACT_NUMBER_TYPES.has(baseName(type)) && PLAIN_NUMBER.test(value)) {
    return value;
  }
  return JSON.stringify(value);
}

/** The type of each item of a list or array. A MAP arrives as a list of { key, value }. */
function elementType(type: TypeNode | undefined): TypeNode | undefined {
  if (type?.kind === 'list' || type?.kind === 'array') return type.element;
  if (type?.kind === 'map') return struct([{ name: 'key', type: type.key }, { name: 'value', type: type.value }]);
  return undefined;
}

/**
 * One result value as text (#5). Raw bytes read as a BLOB (`abc\xAA`), never as
 * `{"0":97,…}`, at the top level or nested in a list or struct; a nested BIGINT that is still a
 * bigint becomes its digits rather than throwing. With the column's `type`, numbers inside a list,
 * struct or map are shown as numbers and only text is quoted (#133).
 */
export function cellText(value: unknown, type?: TypeNode): string {
  if (value === null || value === undefined) return 'NULL';
  if (isBytes(value)) return blobText(value);
  if (typeof value === 'object') {
    if (type) return nestedText(value, type);
    return JSON.stringify(value, (_key, inner: unknown) =>
      isBytes(inner) ? blobText(inner) : typeof inner === 'bigint' ? inner.toString() : inner,
    );
  }
  return String(value);
}

/** True when a cell holds raw bytes, which the studio shows as a BLOB. */
export const isBlobValue = isBytes;

export type FileKind = 'CSV' | 'JSON' | 'Parquet';

function extensionOf(name: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(name.trim());
  return m ? m[1]!.toLowerCase() : '';
}

const startsWith = (bytes: Uint8Array, magic: readonly number[], offset = 0) =>
  bytes.length >= offset + magic.length && magic.every((b, i) => bytes[offset + i] === b);
const PAR1 = [0x50, 0x41, 0x52, 0x31];

export type Detected = { ok: true; kind: FileKind } | { ok: false; diagnostic: DataDiagnostic };

/** Decides the format from magic bytes first, then the extension, then the first character. */
export function detectFormat(name: string, bytes: Uint8Array): Detected {
  return detectSample(name, sampleBytes(bytes));
}

/** detectFormat from a sample (sampleInput): the file's first bytes, its last four and its size. */
export function detectSample(name: string, sample: FileSample): Detected {
  const { head: bytes, tail, size } = sample;
  const ext = extensionOf(name);
  if (startsWith(bytes, PAR1)) {
    if (size < 12 || !startsWith(tail, PAR1, tail.length - 4)) {
      return { ok: false, diagnostic: error('INVALID_FORMAT', 'The file starts like Parquet but is incomplete: its footer is missing.') };
    }
    return { ok: true, kind: 'Parquet' };
  }
  if (startsWith(bytes, [0x4f, 0x62, 0x6a, 0x01]) || ext === 'avro') {
    return { ok: false, diagnostic: error('READER_UNAVAILABLE', 'Avro files are not supported. Convert the file to Parquet, CSV or JSON.') };
  }
  if (startsWith(bytes, [0x1f, 0x8b]) || ['gz', 'zst', 'zip', 'bz2', 'xz'].includes(ext)) {
    return { ok: false, diagnostic: error('INVALID_FORMAT', 'Compressed files are not supported. Decompress the file first.') };
  }
  if (ext === 'parquet') {
    return { ok: false, diagnostic: error('INVALID_FORMAT', 'The file is named .parquet but is not a Parquet file (no PAR1 header).') };
  }
  if (['xlsx', 'xls', 'sqlite', 'db', 'orc', 'arrow', 'feather'].includes(ext)) {
    return { ok: false, diagnostic: error('READER_UNAVAILABLE', `.${ext} files are not supported. Export the data as Parquet, CSV or JSON.`) };
  }
  if (ext === 'json' || ext === 'ndjson' || ext === 'jsonl') return { ok: true, kind: 'JSON' };
  if (ext === 'csv' || ext === 'tsv' || ext === 'txt') return { ok: true, kind: 'CSV' };
  // Unknown extension: JSON if the first non-space character opens an array or object.
  let i = startsWith(bytes, [0xef, 0xbb, 0xbf]) ? 3 : 0;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i += 1;
  return { ok: true, kind: bytes[i] === 0x5b || bytes[i] === 0x7b ? 'JSON' : 'CSV' };
}

/** From this size, the Studio says before reading that a file is large (issue #57). */
export const LARGE_FILE_BYTES = 100 * MiB;

/** Maps a failed pre-import scan (scan-client.ts) to a diagnostic. */
export function scanFailure(failure: unknown, size: number): DataDiagnostic {
  const code = (failure as { code?: unknown } | null)?.code;
  const message = failure instanceof Error ? failure.message.split('\n')[0]!.trim() : String(failure);
  if (code === 'CANCELLED') return error('CANCELLED', 'Cancelled.');
  if (code === 'MEMORY_LIMIT') {
    return error(
      'MEMORY_LIMIT',
      `This browser ran out of memory checking the ${formatSize(size)} file (${message}). Nothing was opened. Close other tabs and try again, or try a smaller file. Parquet files skip this check.`,
    );
  }
  return error('ENGINE_ERROR', `The file check stopped: ${message}`);
}

/** The diagnostic when the browser could not read a picked file (moved, deleted or unreadable). */
function readFailure(failure: unknown): DataDiagnostic {
  const message = failure instanceof Error ? failure.message.split('\n')[0]!.trim() : String(failure);
  return error('ENGINE_ERROR', `The browser could not read the file: ${message}`);
}

/** Maps an engine failure to a Data Studio diagnostic. */
export function engineDiagnostic(failure: unknown, context: string): DataDiagnostic {
  const code = (failure as { code?: unknown } | null)?.code;
  const message = (failure instanceof Error ? failure.message : String(failure)).split('\n')[0]!.trim();
  // The engines keep only DuckDB's first line; the full text is on the cause.
  const cause = (failure as { cause?: unknown } | null)?.cause;
  const full = [failure, cause].map((f) => (f instanceof Error ? f.message : String(f ?? ''))).join('\n');
  if (code === 'CANCELLED') return error('CANCELLED', 'Cancelled.');
  if (code === 'TIMEOUT') return error('TIME_LIMIT', `${context} stopped at its time limit.`);
  // DuckDB puts the offending record on a later line, so look past the first.
  if (/maximum line size|maximum_object_size|maximum object size/i.test(full)) {
    return error(
      'INVALID_FORMAT',
      `${context} failed: one record is longer than ${formatLimit(MAX_RECORD_BYTES)}, the most the engine reads as a single line or object.`,
    );
  }
  if (/out of memory|memory_limit|failed to allocate|could not allocate|\boom\b/i.test(message)) {
    return error(
      'MEMORY_LIMIT',
      code === 'ENGINE_FAILED'
        ? `The local engine stopped: this browser ran out of memory (${message}). It restarts with the next file; a smaller file, or Parquet, needs less.`
        : `${context} ran out of memory in the browser engine: ${message}`,
    );
  }
  // The file is already open here, so the query failed, not the file. readingDiagnostic is for opening one.
  if (code === 'QUERY_FAILED') return error('ENGINE_ERROR', `${context} failed: ${message}`);
  return error('ENGINE_ERROR', `The local engine stopped: ${message}`);
}

/** engineDiagnostic for opening a file: a query that fails there means the file isn't valid. */
export function readingDiagnostic(failure: unknown): DataDiagnostic {
  const found = engineDiagnostic(failure, 'Reading the file');
  const refused = (failure as { code?: unknown } | null)?.code === 'QUERY_FAILED' && found.code === 'ENGINE_ERROR';
  return refused ? { ...found, code: 'INVALID_FORMAT' } : found;
}

/**
 * Applies CSV type overrides in place. Each must name a column and one of its choices, so the
 * engine still reads every value without changing it.
 */
function applyColumnTypes(
  columns: Column[],
  overrides: Readonly<Record<string, string>>,
): { ok: true; changed: Column[] } | { ok: false; diagnostic: DataDiagnostic } {
  const changed: Column[] = [];
  for (const [name, type] of Object.entries(overrides)) {
    const column = columns.find((c) => c.name === name);
    if (!column) return { ok: false, diagnostic: error('INCOMPATIBLE_TYPES', `There is no column "${name}" to change the type of.`) };
    if (!column.choices?.includes(type)) {
      return {
        ok: false,
        diagnostic: error(
          'INCOMPATIBLE_TYPES',
          `"${name}" can't be read as ${type}: not every value fits. Choose one of ${(column.choices ?? []).join(', ')}.`,
        ),
      };
    }
    if (type === column.inferred) continue;
    column.type = scalar(type);
    changed.push(column);
  }
  return { ok: true, changed };
}

function csvSource(path: string, delimiter: Delimiter, columns: Column[]): string {
  const cols = columns.map((c) => `${sqlString(c.name)}: ${sqlString(duckSql(c.type))}`).join(', ');
  return [
    `read_csv(${sqlString(path)}`,
    `delim = ${sqlString(delimiter)}`,
    `quote = '"'`,
    `escape = '"'`,
    'header = true',
    'auto_detect = false',
    // Unquoted empty fields are NULL; quoted empty fields stay empty strings.
    'allow_quoted_nulls = false',
    `max_line_size = ${MAX_RECORD_BYTES + 1}`,
    `buffer_size = ${CSV_BUFFER_BYTES}`,
    `columns = {${cols}})`,
  ].join(', ');
}

function jsonSource(path: string, shape: JsonShape, multiline: boolean, columns: Column[]): string {
  const cols = columns.map((c) => `${sqlString(c.name)}: ${sqlString(duckSql(c.type))}`).join(', ');
  const format = shape === 'array' ? 'array' : multiline ? 'unstructured' : 'newline_delimited';
  return `read_json(${sqlString(path)}, format = '${format}', maximum_object_size = ${MAX_RECORD_BYTES + 1}, columns = {${cols}})`;
}

const parquetSource = (path: string) => `read_parquet(${sqlString(path)})`;

const toNumber = (v: unknown): number => (typeof v === 'number' ? v : Number(v));

/** Columns of a Parquet file, with REQUIRED flags from the file's own schema. */
async function parquetColumns(engine: QueryEngine, path: string, signal?: AbortSignal): Promise<Column[]> {
  const described = await engine.query(`DESCRIBE SELECT * FROM ${parquetSource(path)}`, { maxRows: 100_000, signal });
  const schema = await engine.query(
    `SELECT repetition_type, num_children FROM parquet_schema(${sqlString(path)})`,
    { maxRows: 1_000_000, signal },
  );
  // parquet_schema lists the schema tree depth-first; the root comes first.
  const nodes = schema.rows.map((r) => ({ repetition: String(r.repetition_type ?? ''), children: toNumber(r.num_children ?? 0) || 0 }));
  const skip = (index: number): number => {
    let next = index + 1;
    for (let k = 0; k < (nodes[index]?.children ?? 0); k += 1) next = skip(next);
    return next;
  };
  const required: boolean[] = [];
  for (let i = 1, k = 0; i < nodes.length && k < (nodes[0]?.children ?? 0); k += 1) {
    required.push(nodes[i]!.repetition === 'REQUIRED');
    i = skip(i);
  }
  return described.rows.map((r, index) => ({
    name: String(r.column_name),
    type: parseDuckType(String(r.column_type)),
    required: required.length === described.rows.length ? required[index]! : false,
  }));
}

async function parquetFormat(
  engine: QueryEngine,
  path: string,
  signal?: AbortSignal,
): Promise<ParquetFormat & { rows: number; uncompressed: number }> {
  const file = await engine.query(
    `SELECT created_by, num_rows FROM parquet_file_metadata(${sqlString(path)})`,
    { maxRows: 1, signal },
  );
  const groups = await engine.query(
    `SELECT row_group_id, row_group_num_rows, path_in_schema, compression, total_uncompressed_size FROM parquet_metadata(${sqlString(path)}) ORDER BY row_group_id, column_id`,
    { maxRows: 1_000_000, signal },
  );
  const kv = await engine.query(
    `SELECT coalesce(TRY(decode(key)), key::VARCHAR) AS k, coalesce(TRY(decode(value)), value::VARCHAR) AS v FROM parquet_kv_metadata(${sqlString(path)})`,
    { maxRows: 10_000, signal },
  );
  const { rowGroups, compression } = foldRowGroups(
    groups.rows.map((r) => ({
      group: String(r.row_group_id),
      rows: toNumber(r.row_group_num_rows),
      leaf: String(r.path_in_schema).replaceAll(', ', '.'),
      codec: String(r.compression).toLowerCase(),
    })),
  );
  const metadata: Record<string, string> = {};
  for (const r of kv.rows) {
    const key = String(r.k);
    if (key === 'ARROW:schema') continue;
    Object.defineProperty(metadata, key, { value: String(r.v ?? ''), enumerable: true, writable: true, configurable: true });
  }
  const meta = file.rows[0] ?? {};
  return {
    kind: 'Parquet',
    rowGroups,
    compression,
    created_by: meta.created_by == null ? null : String(meta.created_by),
    metadata,
    rows: toNumber(meta.num_rows ?? 0),
    uncompressed: groups.rows.reduce((sum, r) => sum + (toNumber(r.total_uncompressed_size ?? 0) || 0), 0),
  };
}

/**
 * Row-group sizes, and the codec: one value when every leaf of every group uses it (the
 * oracle's convention), otherwise one leaf → codec map per group.
 */
export function foldRowGroups(chunks: ReadonlyArray<{ group: string; rows: number; leaf: string; codec: string }>): {
  rowGroups: number[];
  compression: ParquetFormat['compression'];
} {
  const sizes = new Map<string, number>();
  const codecs = new Map<string, Record<string, string>>();
  for (const chunk of chunks) {
    sizes.set(chunk.group, chunk.rows);
    const leaves = codecs.get(chunk.group) ?? {};
    Object.defineProperty(leaves, chunk.leaf, { value: chunk.codec, enumerable: true, writable: true, configurable: true });
    codecs.set(chunk.group, leaves);
  }
  const all = new Set(chunks.map((c) => c.codec));
  return {
    rowGroups: [...sizes.values()],
    compression: all.size <= 1 ? ([...all][0] ?? 'uncompressed') : [...codecs.values()],
  };
}

/** Forgets an imported file (when the engine supports it) and its relation. */
export async function releaseTable(engine: StudioEngine, table: ImportedTable | null): Promise<void> {
  if (!table) return;
  try {
    await engine.query(`DROP VIEW IF EXISTS ${relationSql(table)}`);
    await engine.query(`DROP TABLE IF EXISTS ${rowsSql(table)}`);
  } catch {
    // The engine may have restarted; the table is gone then.
  }
  await engine.removeFile?.(table.file.path).catch(() => undefined);
}

/**
 * Makes sure "input" exists. The browser engine restarts after a cancel or time limit, which
 * drops tables but keeps the files at their paths, so every tool calls this before querying.
 */
export async function ensureInput(engine: QueryEngine, table: ImportedTable, signal?: AbortSignal): Promise<void> {
  const session = table.sessionSignal;
  const current = session && signal ? AbortSignal.any([session, signal]) : session ?? signal;
  current?.throwIfAborted();
  await materialize(engine, table, false, current);
}

/** Builds ROWS_SQL (rowsSql) from the source, numbered in file order, and the view "input" (relationSql) over it. */
async function materialize(
  engine: QueryEngine,
  table: Pick<ImportedTable, 'source' | 'columns' | 'ordinal' | 'relation'>,
  replace: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const ord = quoteIdent(table.ordinal);
  const names = [...table.columns.map((c) => quoteIdent(c.name)), ord].join(', ');
  const create = replace ? 'CREATE OR REPLACE' : 'CREATE';
  const ifNot = replace ? '' : ' IF NOT EXISTS';
  const rows = rowsSql(table);
  await engine.query(`${create} TABLE${ifNot} ${rows} AS SELECT * FROM ${table.source} WITH ORDINALITY AS "__dok_src"(${names})`, {
    timeoutMs: IMPORT_TIMEOUT_MS,
    signal,
  });
  await engine.query(`${create} VIEW${ifNot} ${relationSql(table)} AS SELECT * EXCLUDE (${ord}) FROM ${rows}`, { signal });
}

/**
 * Everything an import decides before the engine: the size cap, the format and (CSV, JSON) the
 * scan with its type overrides and notes. Hold this before starting the engine, so a file that
 * fails here never boots it (issue #89).
 */
export interface PreparedImport {
  kind: FileKind;
  /** Inferred (CSV, JSON) columns; empty for Parquet, whose schema the engine reads. */
  columns: Column[];
  expectedRows: number | null;
  /** See ImportedTable.rounded. */
  rounded?: JsonScan['rounded'];
  format: FileFormat | null;
  csv: { delimiter: Delimiter } | null;
  json: { shape: JsonShape; multiline: boolean } | null;
  notes: DataDiagnostic[];
}

export type PrepareOutcome = { ok: true; prepared: PreparedImport } | { ok: false; diagnostics: DataDiagnostic[] };

/**
 * The checks before the engine, following spec.md. `scan` runs the CSV/JSON scan: in process by
 * default; the browser passes its scan worker. A scanner failure (or `signal` aborting) rejects.
 */
export async function prepareImport(input: InputFile, options: ImportOptions = {}, scan: Scanner = scanInProcess): Promise<PrepareOutcome> {
  const { signal } = options;
  const size = inputSize(input);
  // Before anything is read: no format reads more than the largest limit.
  if (size > MAX_FILE_BYTES) return { ok: false, diagnostics: [fileLimitDiagnostic(size)] };
  let sample: FileSample;
  try {
    sample = await sampleInput(input);
  } catch (failure) {
    return { ok: false, diagnostics: [readFailure(failure)] };
  }
  if (signal?.aborted) throw cancelled();
  const detected = detectSample(input.name, sample);
  if (!detected.ok) return { ok: false, diagnostics: [detected.diagnostic] };
  // Then by format, still from the first and last bytes only.
  if (size > FILE_LIMITS[detected.kind]) return { ok: false, diagnostics: [fileLimitDiagnostic(size, detected.kind)] };
  const source: ScanSource = input.bytes ? { bytes: input.bytes } : { file: input.file! };

  const prepared: PreparedImport = { kind: detected.kind, columns: [], expectedRows: null, format: null, csv: null, json: null, notes: [] };
  const { notes } = prepared;

  if (detected.kind === 'CSV') {
    const delimiter = options.delimiter && options.delimiter !== 'auto' ? options.delimiter : undefined;
    const scanned = await scan({ kind: 'CSV', ...source, delimiter }, signal);
    if (scanned.kind !== 'CSV') throw new Error('The file check answered for the wrong format.');
    const found = scanned.scan;
    if (!found.ok) {
      const { code, message, record, expected, actual } = found;
      return {
        ok: false,
        diagnostics: [
          error(code, message, {
            ...(code === 'RAGGED_ROW' ? { record, expected, actual } : {}),
            ...(code === 'RAGGED_ROW' || code === 'INVALID_FORMAT' ? { doctor: true } : {}),
          }),
        ],
      };
    }
    const columns: Column[] = found.columns.map((name, i) => ({
      name,
      type: scalar(found.types[i]!),
      required: false,
      inferred: found.types[i]!,
      choices: found.choices[i]!,
    }));
    const overridden = applyColumnTypes(columns, options.columnTypes ?? {});
    if (!overridden.ok) return { ok: false, diagnostics: [overridden.diagnostic] };
    if (overridden.changed.length > 0) {
      notes.push({
        level: 'info',
        code: 'TYPE_OVERRIDE',
        message: `Column ${overridden.changed.length === 1 ? 'type' : 'types'} set by hand: ${overridden.changed
          .map((c) => `"${c.name}" ${displayType(c.type)} (inferred ${c.inferred})`)
          .join(', ')}.`,
      });
    }
    prepared.columns = columns;
    prepared.expectedRows = found.records;
    prepared.format = { kind: 'CSV', delimiter: found.delimiter, quote: '"', bom: found.bom };
    prepared.csv = { delimiter: found.delimiter };
    if (found.pipes) {
      notes.push({
        level: 'warning',
        code: 'PIPE_SEPARATED',
        message: `The file opened as one column, and its header holds pipes: ${quoteCell(found.columns[0]!)}. The viewer splits a CSV file on commas, semicolons or tabs, not on pipes.`,
        doctor: true,
      });
    }
    if (found.headerData.length > 0) notes.push(headerDataDiagnostic(found.headerData));
    if (found.renamed.length > 0) {
      notes.push({
        level: 'warning',
        code: 'HEADER_RENAMED',
        message: `Renamed ${found.renamed.length === 1 ? 'a header' : `${found.renamed.length} headers`} so every column has a unique name: ${found.renamed
          .map((r) => `column ${r.index + 1} "${r.from}" → "${r.to}"`)
          .join(', ')}.`,
      });
    }
    if (found.blankLines > 0) {
      notes.push({
        level: 'warning',
        code: 'BLANK_LINES_SKIPPED',
        message: `Skipped ${found.blankLines} empty ${found.blankLines === 1 ? 'line' : 'lines'}.`,
      });
    }
  } else if (detected.kind === 'JSON') {
    const scanned = await scan({ kind: 'JSON', ...source }, signal);
    if (scanned.kind !== 'JSON') throw new Error('The file check answered for the wrong format.');
    const found = scanned.scan;
    if (!found.ok) {
      return {
        ok: false,
        diagnostics: [error(found.code, found.message, found.path ? { path: found.path } : {})],
      };
    }
    prepared.columns = found.columns.map((c) => ({ ...c, required: false }));
    prepared.expectedRows = found.records;
    prepared.format = { kind: 'JSON', shape: found.shape };
    prepared.json = { shape: found.shape, multiline: found.multiline };
    if (found.outOfRange.length > 0) {
      // Like CSV, never let DuckDB turn 1e400 into NULL or 1e-400 into 0 without a word (issue #145).
      const list = (kind: 'overflow' | 'underflow' | 'wide') =>
        found.outOfRange
          .filter((o) => o.kind === kind)
          .map((o) => `"${o.path}" (${o.value})`)
          .join(', ');
      const parts = [
        list('overflow') && `read as text, because a number there is too large for floating point and would become NULL: ${list('overflow')}`,
        list('wide') && `read as text, because a whole number there has more than 38 digits: ${list('wide')}`,
        list('underflow') && `a number too small for floating point is read as 0 in ${list('underflow')}`,
      ].filter(Boolean);
      notes.push({
        level: 'warning',
        code: 'NUMBER_OUT_OF_RANGE',
        message: `${parts.join('; ').replace(/^./, (c) => c.toUpperCase())}.`,
      });
    }
    if (found.rounded.length > 0) {
      prepared.rounded = found.rounded;
      notes.push(roundedDiagnostic(found.rounded));
    }
  }
  return { ok: true, prepared };
}

const CELL_SHOWN = 60;
/** A header cell in a message, quoted and cut to a readable length. */
const quoteCell = (cell: string): string => `"${cell.length > CELL_SHOWN ? `${cell.slice(0, CELL_SHOWN)}…` : cell}"`;

const HEADER_CELLS_SHOWN = 3;

/** Says that the first row, which is always read as the header, looks like a record (#131). */
function headerDataDiagnostic(cells: readonly string[]): DataDiagnostic {
  const more = cells.length - HEADER_CELLS_SHOWN;
  return {
    level: 'warning',
    code: 'DATA_IN_HEADER',
    message: `The first row looks like data, not column names: ${cells.slice(0, HEADER_CELLS_SHOWN).map(quoteCell).join(', ')}${
      more > 0 ? ` and ${more.toLocaleString('en-US')} more` : ''
    }. It was read as the header, so it is not among the records. If the file has no header, add a row of column names at the top and open it again.`,
  };
}

const ROUNDED_SHOWN = 3;

/**
 * Says which columns hold a number DuckDB's JSON reader rounds. It rounds a long decimal while it
 * reads the file, so no column type can keep it: the only way is to quote it in the file itself.
 */
function roundedDiagnostic(rounded: JsonScan['rounded']): DataDiagnostic {
  const shown = rounded.slice(0, ROUNDED_SHOWN).map((r) => `"${r.path}" (${r.value} is read as ${plainNumber(Number(r.value))})`);
  const more = rounded.length - shown.length;
  return {
    level: 'warning',
    code: 'PRECISION_LOSS',
    message: `Some numbers have more digits than floating point keeps, so they were rounded when the file was read: ${shown.join(', ')}${
      more > 0 ? `, and ${more.toLocaleString('en-US')} more ${more === 1 ? 'column or field' : 'columns or fields'}` : ''
    }. Different numbers can look equal. To keep every digit, write these values in quotes in the JSON file.`,
  };
}

/** A finite double as JavaScript prints it, but whole numbers in full: 10000000000000000000, not 1e19. */
const plainNumber = (value: number): string => (Number.isInteger(value) && Math.abs(value) < 1e38 ? BigInt(value).toString() : String(value));

/**
 * Imports one file into the relation "input", following spec.md. Pass `prepared` (from
 * prepareImport with the same input and options) to skip the checks already done.
 */
export async function importFile(
  engine: StudioEngine,
  input: InputFile,
  options: ImportOptions & { prepared?: PreparedImport } = {},
): Promise<ImportOutcome> {
  const { signal } = options;
  const relation = options.relation;
  if (relation !== undefined && !RELATION_NAME.test(relation)) {
    throw new RangeError(`"${relation}" is not a relation name importFile accepts (lower-case letters, digits and _).`);
  }
  // Left out for "input", so Data Studio's tables look exactly as they did before relations had names.
  const named = relation === undefined || relation === INPUT_RELATION ? {} : { relation };
  let prepared = options.prepared;
  if (!prepared) {
    const outcome = await prepareImport(input, options);
    if (!outcome.ok) return outcome;
    prepared = outcome.prepared;
  }
  const { kind, csv, json } = prepared;
  // Copies: the Parquet path fills these in, and a prepared import may be reused.
  const notes = [...prepared.notes];
  let columns = prepared.columns;
  let expectedRows = prepared.expectedRows;
  let format = prepared.format;
  let dataBytes = inputSize(input);

  let file: RegisteredFile;
  try {
    const data = input.file ?? input.bytes;
    if (!data) throw new TypeError('There is no file to read.');
    file = await engine.registerFile(input.name, data);
  } catch (failure) {
    return { ok: false, diagnostics: [readingDiagnostic(failure)] };
  }

  try {
    if (kind === 'Parquet') {
      columns = await parquetColumns(engine, file.path, signal);
      const meta = await parquetFormat(engine, file.path, signal);
      const { rows, uncompressed, ...rest } = meta;
      const dataLimit = options.parquetDataLimit ?? PARQUET_DATA_LIMIT;
      if (uncompressed > dataLimit) {
        // From the footer alone, before a single record is read into memory.
        await releaseTable(engine, { file, ...named } as ImportedTable);
        return {
          ok: false,
          diagnostics: [
            error(
              'FILE_LIMIT',
              `The file holds ${formatSize(uncompressed)} of data once uncompressed. The file tools read Parquet files holding up to ${formatLimit(dataLimit)}, rather than risk running this tab out of memory. No records were read.`,
            ),
          ],
        };
      }
      format = rest;
      expectedRows = rows;
      dataBytes = uncompressed;
    }
    const source = csv
      ? csvSource(file.path, csv.delimiter, columns)
      : json
        ? jsonSource(file.path, json.shape, json.multiline, columns)
        : parquetSource(file.path);

    const ordinal = ordinalColumn(columns);
    await materialize(engine, { source, columns, ordinal, ...named }, true, signal);
    const count = await engine.query(`SELECT count(*) AS n FROM ${relationSql(named)}`, { signal });
    const rowCount = toNumber(count.rows[0]?.n ?? 0);
    if (expectedRows !== null && rowCount !== expectedRows) {
      await releaseTable(engine, { file, ...named } as ImportedTable);
      return {
        ok: false,
        diagnostics: [
          error(
            'INVALID_FORMAT',
            `The engine read ${rowCount} records, but the file check found ${expectedRows}. Nothing is shown rather than a partial table.`,
          ),
        ],
      };
    }
    if (rowCount === 0) {
      notes.push({ level: 'info', code: 'EMPTY_TABLE', message: 'The file has a schema but no records.' });
    }
    return {
      ok: true,
      table: { file, format: format!, columns, declared: kind === 'Parquet', source, ordinal, rowCount, diagnostics: notes, dataBytes, ...(prepared.rounded ? { rounded: prepared.rounded } : {}), ...named },
    };
  } catch (failure) {
    await releaseTable(engine, { file, ...named } as ImportedTable);
    return { ok: false, diagnostics: [readingDiagnostic(failure)] };
  }
}

/** Rows of a result as arrays, in column order. */
export function rowArrays(result: QueryResult): unknown[][] {
  return result.rows.map((row) => result.columns.map((c) => row[c.name] ?? null));
}

/**
 * The first `limit` records of the table ("input" unless it was imported under another name), in file
 * order: by default as many as the preview shows for its width (previewLimit).
 */
export async function previewRows(
  engine: QueryEngine,
  table: ImportedTable,
  limit = previewLimit(table.columns.length),
  signal?: AbortSignal,
): Promise<unknown[][]> {
  await ensureInput(engine, table, signal);
  const ord = quoteIdent(table.ordinal);
  const result = await engine.query(`SELECT * EXCLUDE (${ord}) FROM ${rowsSql(table)} ORDER BY ${ord} LIMIT ${limit}`, { maxRows: limit, signal });
  return rowArrays(result);
}

export interface ViewerOutput {
  format: FileFormat;
  schema: Array<[string, string]>;
  rowCount: number;
  sampleCount: number;
  sample: unknown[][];
}

/** The DAT-03 result: format details, schema, row count and the first records (previewLimit). */
export async function viewTable(engine: QueryEngine, table: ImportedTable, signal?: AbortSignal): Promise<ViewerOutput> {
  const sample = await previewRows(engine, table, previewLimit(table.columns.length), signal);
  return {
    format: table.format,
    schema: table.columns.map((c) => [c.name, displayType(c.type)]),
    rowCount: table.rowCount,
    sampleCount: sample.length,
    sample,
  };
}

/** A one-line description of the format, for the UI. */
export function describeFormat(format: FileFormat): string {
  if (format.kind === 'CSV') {
    return `CSV · ${DELIMITER_NAMES[format.delimiter]}-separated · double quotes · ${format.bom ? 'UTF-8 BOM removed' : 'no BOM'}`;
  }
  if (format.kind === 'JSON') return format.shape === 'array' ? 'JSON · array of objects' : 'JSON · one object per line';
  return `Parquet · ${format.rowGroups.length} row ${format.rowGroups.length === 1 ? 'group' : 'groups'}`;
}
