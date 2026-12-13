/**
 * Downloads for Data Studio (issue #58): save a result as CSV, JSON, NDJSON or Parquet, or copy
 * its first rows as a Markdown table. Pure TypeScript, no DOM; the studio saves the bytes with a
 * Blob URL, so nothing goes over the network.
 *
 * Two paths:
 * - Engine exports cover the whole result, not the rows on screen. DuckDB writes the file inside
 *   the locked engine (exportQuery: a fixed COPY to a generated /user/ path, read back as bytes),
 *   so exact numbers, NULLs and nested values are written by DuckDB itself.
 * - Small results that live in the page (the column profile) are serialized here.
 *
 * Every engine export is capped at EXPORT_ROW_CAP rows. A result over the cap is refused rather
 * than cut short: a file never silently holds part of a result.
 */
import type { QueryEngine } from '@dataopskit/core';
import { NonFiniteJsonError, type ExportedFile, type ExportFileOptions, type ExportFormat, type ExportQueryOptions } from '@dataopskit/engines';
import { cellText as valueText, ensureInput, isBlobValue, rowsSql, type DataDiagnostic, type ImportedTable } from './logic.ts';
import { quoteIdent, type TypeNode } from './types.ts';

export type { ExportedFile, ExportFileOptions, ExportFormat } from '@dataopskit/engines';

/** The most rows one download may hold. */
export const EXPORT_ROW_CAP = 1_000_000;
/** The deadline per download, enforced from outside the engine like a Run's. */
export const EXPORT_TIME_LIMIT_MS = 120_000;
/** Rows copied by "Copy as Markdown". */
export const MARKDOWN_ROWS = 20;

export const ENGINE_FORMATS: readonly ExportFormat[] = ['csv', 'json', 'ndjson', 'parquet'];
export const PAGE_FORMATS: readonly ExportFormat[] = ['csv', 'json', 'ndjson'];

export const FORMAT_LABELS: Readonly<Record<ExportFormat, string>> = {
  csv: 'CSV',
  json: 'JSON',
  ndjson: 'NDJSON',
  parquet: 'Parquet',
};

const FILE_TYPES: Readonly<Record<ExportFormat, { mime: string; extension: string }>> = {
  csv: { mime: 'text/csv', extension: 'csv' },
  json: { mime: 'application/json', extension: 'json' },
  ndjson: { mime: 'application/x-ndjson', extension: 'ndjson' },
  parquet: { mime: 'application/vnd.apache.parquet', extension: 'parquet' },
};

/** The engine as Data Studio sees it: exportQuery exists on the DuckDB engines (browser and Node). */
export type ExportEngine = QueryEngine & {
  exportQuery?(select: string, format: ExportFormat, opts?: ExportQueryOptions): Promise<ExportedFile>;
};

export type ExportOutcome = { ok: true; file: ExportedFile } | { ok: false; diagnostics: DataDiagnostic[] };

const fail = (code: string, message: string): ExportOutcome => ({ ok: false, diagnostics: [{ level: 'error', code, message }] });
const count = (n: number) => n.toLocaleString('en-US');

export function overCapMessage(cap = EXPORT_ROW_CAP): string {
  return `The result has more than ${count(cap)} rows, the most one download holds, so nothing was saved. Add a filter, LIMIT or an aggregate in SQL.`;
}

/** Maps a failed export to a diagnostic. Errors never come with a partial file. */
export function exportDiagnostic(e: unknown): DataDiagnostic {
  const code = (e as { code?: unknown } | null)?.code;
  const message = (e instanceof Error ? e.message : String(e)).split('\n')[0]!.trim();
  const error = (c: string, m: string): DataDiagnostic => ({ level: 'error', code: c, message: m });
  // ensureInput throws the signal's own AbortError when the cancel lands before the engine is asked.
  if (code === 'CANCELLED' || (e as { name?: unknown } | null)?.name === 'AbortError') return error('CANCELLED', 'The download was cancelled. Nothing was saved.');
  if (code === 'TIMEOUT') {
    return error('TIME_LIMIT', `Writing the file took more than ${EXPORT_TIME_LIMIT_MS / 1000} seconds and was stopped. Nothing was saved.`);
  }
  if (/out of memory|failed to allocate|could not allocate/i.test(message)) {
    return error('MEMORY_LIMIT', `Writing the file needed more memory than this tab allows: ${message}`);
  }
  const cause = (e as { cause?: { code?: unknown } } | null)?.cause;
  if (code === 'NONFINITE_JSON' || cause?.code === 'NONFINITE_JSON') return error('JSON_NONFINITE', message);
  if (code === 'INVALID_ARGUMENT') return error('EXPORT_UNAVAILABLE', message);
  if (code === 'QUERY_FAILED' || code === undefined) return error('EXPORT_FAILED', `The file could not be written: ${message}`);
  return error('ENGINE_ERROR', `The local engine stopped: ${message}`);
}

/**
 * Drops trailing semicolons, comments and whitespace from one statement, so it can sit inside
 * parentheses. Strings, quoted names, dollar quotes and comments are skipped as the parser would.
 * Callers check the wrapped statement again with the engine's parser: a mistake here fails closed.
 */
export function trimStatementEnd(sql: string): string {
  const n = sql.length;
  let end = 0;
  let i = 0;
  while (i < n) {
    const ch = sql[i]!;
    if (ch === '-' && sql[i + 1] === '-') {
      const newline = sql.indexOf('\n', i);
      i = newline === -1 ? n : newline;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql.startsWith('/*', i)) {
          depth += 1;
          i += 2;
        } else if (sql.startsWith('*/', i)) {
          depth -= 1;
          i += 2;
        } else i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      i += 1;
      while (i < n) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      end = i;
      continue;
    }
    if (ch === '$') {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        i = close === -1 ? n : close + tag.length;
        end = i;
        continue;
      }
    }
    if (!/\s/.test(ch)) end = i + 1;
    i += 1;
  }
  const trimmed = sql.slice(0, end);
  return trimmed.endsWith(';') ? trimStatementEnd(trimmed.slice(0, -1)) : trimmed;
}

/** One SELECT, capped one row past the limit so "over the cap" can be told from "at the cap". */
export function cappedSelect(select: string, cap = EXPORT_ROW_CAP): string {
  return `SELECT * FROM (\n${select}\n) LIMIT ${cap + 1}`;
}

/**
 * Runs an export of a SELECT the caller has already checked (and capped with cappedSelect), and
 * refuses the file if it holds more than `cap` rows.
 */
export async function exportChecked(
  engine: ExportEngine,
  capped: string,
  format: ExportFormat,
  options: { signal?: AbortSignal; cap?: number; file?: ExportFileOptions } = {},
): Promise<ExportOutcome> {
  const cap = options.cap ?? EXPORT_ROW_CAP;
  if (!engine.exportQuery) return fail('EXPORT_UNAVAILABLE', 'This engine cannot write files.');
  try {
    const file = await engine.exportQuery(capped, format, { timeoutMs: EXPORT_TIME_LIMIT_MS, signal: options.signal, file: options.file });
    if (file.rows > cap) return fail('EXPORT_LIMIT', overCapMessage(cap));
    return { ok: true, file };
  } catch (e) {
    return { ok: false, diagnostics: [exportDiagnostic(e)] };
  }
}

/** The imported file's records ("input"), in file order. Tool-built, so no statement check. */
export function inputSelect(table: Pick<ImportedTable, 'ordinal' | 'relation'>): string {
  const ord = quoteIdent(table.ordinal);
  return `SELECT * EXCLUDE (${ord}) FROM ${rowsSql(table)} ORDER BY ${ord}`;
}

/** Every record of the imported file, in file order: the Preview's download and the Convert tab (DAT-04). */
export async function exportInput(
  engine: ExportEngine,
  table: ImportedTable,
  format: ExportFormat,
  options: { signal?: AbortSignal; cap?: number; file?: ExportFileOptions } = {},
): Promise<ExportOutcome> {
  const cap = options.cap ?? EXPORT_ROW_CAP;
  if (table.rowCount > cap) return fail('EXPORT_LIMIT', overCapMessage(cap));
  try {
    await ensureInput(engine, table, options.signal);
  } catch (e) {
    return { ok: false, diagnostics: [exportDiagnostic(e)] };
  }
  return exportChecked(engine, cappedSelect(inputSelect(table), cap), format, options);
}

// ---------------------------------------------------------------------------
// Results that live in the page

type Cell = unknown;

/**
 * The type of each value in a page-built table, so numbers inside nested values are written as
 * numbers and only text is quoted (#133, #146): one type per column, or a function of the row and
 * column when one table's rows come from different columns (the Profile's top values).
 */
export type ValueTypes = readonly (TypeNode | undefined)[] | ((row: number, column: number) => TypeNode | undefined);

const typeAt = (types: ValueTypes | undefined, row: number, column: number): TypeNode | undefined =>
  typeof types === 'function' ? types(row, column) : types?.[column];

function cellText(value: Cell, type?: TypeNode): string {
  // Raw bytes as a BLOB rather than {"0":97,…} (#5); null stays JSON's null, as before.
  return value === null ? 'null' : valueText(value, type);
}

/**
 * RFC 4180 CSV, written the way DuckDB writes it: a header, commas, double quotes doubled, a
 * field quoted when it holds a comma, quote or line break. NULL is an unquoted empty field and the
 * empty string is "", so the two stay distinct. Values are never changed (no formula escaping).
 */
export function csvText(columns: readonly string[], rows: readonly (readonly Cell[])[], types?: ValueTypes): string {
  const field = (value: Cell, type?: TypeNode) => {
    if (value === null || value === undefined) return '';
    const text = cellText(value, type);
    return text === '' || /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = [columns.map((c) => field(c)).join(',')];
  rows.forEach((row, r) => lines.push(columns.map((_, i) => field(row[i] ?? null, typeAt(types, r, i))).join(',')));
  return `${lines.join('\n')}\n`;
}

function record(columns: readonly string[], row: readonly Cell[]): Record<string, Cell> {
  const out: Record<string, Cell> = {};
  columns.forEach((name, i) => {
    // An own key, so a column named "__proto__" stays a column.
    Object.defineProperty(out, name, { value: row[i] ?? null, enumerable: true, writable: true, configurable: true });
  });
  return out;
}

/** True if a value holds NaN or ±Infinity, at any depth. JSON.stringify would write them as null. */
function holdsNonFinite(value: Cell): boolean {
  if (typeof value === 'number') return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(holdsNonFinite);
  if (value !== null && typeof value === 'object') return Object.values(value).some(holdsNonFinite);
  return false;
}

/** The first column that holds NaN or ±Infinity anywhere in `rows`, if any. */
export function nonFiniteColumn(columns: readonly string[], rows: readonly (readonly Cell[])[]): string | undefined {
  for (const row of rows) {
    const i = columns.findIndex((_, c) => holdsNonFinite(row[c]));
    if (i >= 0) return columns[i];
  }
  return undefined;
}

/** One record as JSON text, each nested value written by its type (see ValueTypes). */
function typedRecord(columns: readonly string[], row: readonly Cell[], type: (column: number) => TypeNode | undefined): string {
  const value = (cell: Cell, t: TypeNode | undefined) =>
    t && cell !== null && typeof cell === 'object' && !isBlobValue(cell) ? valueText(cell, t) : JSON.stringify(cell);
  return `{${columns.map((name, i) => `${JSON.stringify(name)}:${value(row[i] ?? null, type(i))}`).join(',')}}`;
}

/**
 * A JSON array of objects, or NDJSON (one object per line). Values are written as they are held,
 * except that with `types` numbers inside nested values are written as numbers, with every digit.
 * NaN and ±Infinity have no JSON form (JSON.stringify would turn them into null without a word), so
 * a row holding one throws NonFiniteJsonError, the same refusal as an engine export.
 */
export function jsonText(columns: readonly string[], rows: readonly (readonly Cell[])[], lines = false, types?: ValueTypes): string {
  const column = nonFiniteColumn(columns, rows);
  if (column !== undefined) throw new NonFiniteJsonError(column, 'Download CSV instead, which keeps these values.');
  const records = rows.map((row, r) =>
    types ? typedRecord(columns, row, (c) => typeAt(types, r, c)) : JSON.stringify(record(columns, row)),
  );
  if (lines) return records.map((r) => `${r}\n`).join('');
  return records.length === 0 ? '[]\n' : `[\n${records.map((r) => `\t${r}`).join(',\n')}\n]\n`;
}

/** A page-built file, or the diagnostic that refuses it (NaN or Infinity in JSON). */
export function pageExport(
  format: Exclude<ExportFormat, 'parquet'>,
  columns: readonly string[],
  rows: readonly (readonly Cell[])[],
  types?: ValueTypes,
): ExportOutcome {
  try {
    return { ok: true, file: pageFile(format, columns, rows, types) };
  } catch (e) {
    return { ok: false, diagnostics: [exportDiagnostic(e)] };
  }
}

/** Bytes of a page-built file in the same shape as an engine export. Throws NonFiniteJsonError (see jsonText). */
export function pageFile(
  format: Exclude<ExportFormat, 'parquet'>,
  columns: readonly string[],
  rows: readonly (readonly Cell[])[],
  types?: ValueTypes,
): ExportedFile {
  const text = format === 'csv' ? csvText(columns, rows, types) : jsonText(columns, rows, format === 'ndjson', types);
  return { format, bytes: new TextEncoder().encode(text), rows: rows.length, ...FILE_TYPES[format] };
}

function markdownCell(value: Cell, type?: TypeNode): string {
  if (value === null || value === undefined) return '*NULL*';
  return cellText(value, type)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/[\\|*_`]/g, (c) => `\\${c}`)
    .replace(/\r\n|\r|\n/g, '<br>');
}

/**
 * A GitHub-flavored Markdown table of the first `limit` rows. Pipes, backslashes and emphasis
 * characters are escaped, HTML is written as entities, and line breaks become <br>. SQL NULL is
 * *NULL* in italics; the text "NULL" stays plain and the empty string is an empty cell. `types`
 * are the values' types, so numbers inside nested values are written as on screen (#133).
 */
export function markdownTable(
  columns: readonly string[],
  rows: readonly (readonly Cell[])[],
  limit = MARKDOWN_ROWS,
  types?: ValueTypes,
): string {
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`;
  const out = [line(columns.map((c) => markdownCell(c) || ' ')), line(columns.map(() => '---'))];
  rows.slice(0, limit).forEach((row, r) => out.push(line(columns.map((_, i) => markdownCell(row[i] ?? null, typeAt(types, r, i))))));
  return `${out.join('\n')}\n`;
}

/**
 * The download's file name: the source file's name without its extension, made safe for every
 * operating system, plus a suffix and the format's extension. "orders.csv" → "orders-query.parquet".
 */
export function downloadName(sourceName: string, suffix: string, format: ExportFormat): string {
  const base = sourceName
    .replace(/\.[A-Za-z0-9]{1,12}$/, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 100);
  return `${base || 'data'}${suffix}.${FILE_TYPES[format].extension}`;
}
