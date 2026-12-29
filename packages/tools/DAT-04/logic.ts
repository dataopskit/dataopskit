/**
 * DAT-04 · CSV, JSON and Parquet converter: what to write, under which name, and what changes on
 * the way. The file itself is written by DuckDB through Data Studio's export path (DAT-03's
 * exportInput), so exact numbers, NULLs and the row cap behave as in every other download.
 * Pure TypeScript, no DOM.
 */
import { EXPORT_COMPRESSIONS, EXPORT_DELIMITERS, type ExportCompression, type ExportDelimiter } from '@dataopskit/engines/export';
import { downloadName, exportInput, type ExportEngine, type ExportFileOptions, type ExportFormat, type ExportOutcome } from '@dataopskit/tool-dat-03/export';
import type { FileFormat, ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { baseName, decimalParams, isNested, type TypeNode } from '@dataopskit/tool-dat-03/types';

export interface ConvertSettings {
  format: ExportFormat;
  /** CSV only. */
  delimiter: ExportDelimiter;
  /** CSV only: write the column names as the first row. */
  header: boolean;
  /** Parquet only. */
  compression: ExportCompression;
}

export const DEFAULT_SETTINGS: ConvertSettings = { format: 'csv', delimiter: ',', header: true, compression: 'snappy' };

export const DELIMITER_LABELS: Readonly<Record<ExportDelimiter, string>> = {
  ',': 'Comma (,)',
  ';': 'Semicolon (;)',
  '\t': 'Tab (saved as .tsv)',
  '|': 'Pipe (|)',
};

export const COMPRESSION_LABELS: Readonly<Record<ExportCompression, string>> = {
  snappy: 'Snappy (default)',
  zstd: 'Zstandard',
  gzip: 'Gzip',
  uncompressed: 'None',
};

export const DELIMITER_CHOICES = EXPORT_DELIMITERS;
export const COMPRESSION_CHOICES = EXPORT_COMPRESSIONS;

/** The format offered first for a file: Parquet for a CSV or JSON file, CSV for a Parquet file. */
export function suggestedFormat(source: FileFormat): ExportFormat {
  return source.kind === 'Parquet' ? 'csv' : 'parquet';
}

/** The options that apply to the chosen format; the engine refuses the others. */
export function fileOptions(settings: ConvertSettings): ExportFileOptions {
  if (settings.format === 'csv') return { delimiter: settings.delimiter, header: settings.header };
  if (settings.format === 'parquet') return { compression: settings.compression };
  return {};
}

const isTsv = (settings: ConvertSettings) => settings.format === 'csv' && settings.delimiter === '\t';

/** "orders.csv" → "orders.parquet"; tab-separated CSV is saved as .tsv. */
export function outputName(sourceName: string, settings: ConvertSettings): string {
  const name = downloadName(sourceName, '', settings.format);
  return isTsv(settings) ? name.replace(/\.csv$/, '.tsv') : name;
}

/** Writes every record of the imported file in the chosen format, or says why it can't. */
export async function convertTable(
  engine: ExportEngine,
  table: ImportedTable,
  settings: ConvertSettings,
  options: { signal?: AbortSignal; cap?: number } = {},
): Promise<ExportOutcome> {
  const outcome = await exportInput(engine, table, settings.format, { ...options, file: fileOptions(settings) });
  if (!outcome.ok || !isTsv(settings)) return outcome;
  return { ok: true, file: { ...outcome.file, mime: 'text/tab-separated-values', extension: 'tsv' } };
}

/** Every scalar type inside a type, the type itself when it is scalar. */
function leaves(type: TypeNode): TypeNode[] {
  switch (type.kind) {
    case 'scalar':
      return [type];
    case 'list':
    case 'array':
      return leaves(type.element);
    case 'struct':
      return type.fields.flatMap((f) => leaves(f.type));
    case 'map':
      return [...leaves(type.key), ...leaves(type.value)];
  }
}

const NAMES_SHOWN = 3;

/** "a", "a" and "b", or "a", "b", "c" and 4 more. */
export function nameList(names: readonly string[]): string {
  const quoted = names.slice(0, NAMES_SHOWN).map((n) => `"${n}"`);
  const more = names.length - quoted.length;
  if (more > 0) return `${quoted.join(', ')} and ${more.toLocaleString('en-US')} more`;
  return quoted.length < 2 ? quoted.join('') : `${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)!}`;
}

const DATE_TIME = new Set(['DATE', 'TIME', 'TIMETZ', 'TIMESTAMP', 'TIMESTAMPTZ', 'TIMESTAMP_S', 'TIMESTAMP_MS', 'TIMESTAMP_NS', 'INTERVAL']);
const WIDE_INTEGER = new Set(['BIGINT', 'UBIGINT', 'HUGEINT', 'UHUGEINT']);
/** The most significant digits a double, and so JavaScript's JSON.parse, always keeps. */
const SAFE_DIGITS = 15;

/**
 * What the new file won't hold as the source did, for these columns and this format. Each line is a
 * fact about DuckDB's writer, checked against its output in logic.test.ts.
 */
export function conversionNotes(table: Pick<ImportedTable, 'columns' | 'format' | 'rounded'>, settings: ConvertSettings): string[] {
  const { format } = settings;
  const having = (test: (leaf: TypeNode) => boolean) => table.columns.filter((c) => leaves(c.type).some(test)).map((c) => c.name);
  const named = (...types: string[]) => having((t) => types.includes(baseName(t)));
  const notes: string[] = [];

  // First: the only change here that alters a value, and it has already happened.
  if (table.rounded && table.rounded.length > 0) {
    notes.push(
      `Some numbers in ${nameList(table.rounded.map((r) => r.path))} were rounded when the JSON file was read, so the new file holds the rounded values. To keep every digit, write them in quotes in the JSON file.`,
    );
  }

  if (format === 'csv') {
    notes.push('CSV holds no column types, so the next program to open the file works them out again.');
    notes.push('Import untrusted CSV as text. Spreadsheet apps can interpret values as formulas.');
    if (!settings.header) notes.push('Without a header row, the column names are not in the file.');
    const nested = table.columns.filter((c) => isNested(c.type)).map((c) => c.name);
    if (nested.length > 0) {
      notes.push(`Nested values in ${nameList(nested)} become text such as [1, 2] or {'a': 1}, which is not JSON. Choose JSON, NDJSON or Parquet to keep the structure.`);
    }
  }

  if (format === 'json' || format === 'ndjson') {
    const dates = having((t) => DATE_TIME.has(baseName(t)));
    if (dates.length > 0) notes.push(`JSON has no date or time type, so ${nameList(dates)} ${dates.length === 1 ? 'is' : 'are'} written as text.`);
    const scaled = having((t) => (decimalParams(t)?.scale ?? 0) > 0);
    if (scaled.length > 0) notes.push(`Decimals in ${nameList(scaled)} are written by value, so 12.50 becomes 12.5.`);
    const wide = having((t) => WIDE_INTEGER.has(baseName(t)) || (decimalParams(t)?.precision ?? 0) > SAFE_DIGITS);
    if (wide.length > 0) {
      notes.push(`Numbers in ${nameList(wide)} are written with every digit, but JavaScript's JSON.parse rounds integers above 9007199254740992.`);
    }
    const floats = named('FLOAT', 'DOUBLE');
    if (floats.length > 0) notes.push(`If ${nameList(floats)} ${floats.length === 1 ? 'holds' : 'hold'} NaN or Infinity, the file is refused, because JSON has no form for them.`);
  }

  if (format !== 'parquet') {
    const instants = named('TIMESTAMPTZ');
    if (instants.length > 0) notes.push(`Timestamps in ${nameList(instants)} are written in UTC, such as 2026-11-02 09:15:00+00.`);
    const blobs = named('BLOB');
    if (blobs.length > 0) notes.push(`Binary values in ${nameList(blobs)} become text, with unprintable bytes written as \\x00.`);
    return notes;
  }

  if (table.format.kind === 'Parquet') {
    notes.push("The rows and column types carry over. The source's key/value metadata, row-group sizes and required-column marks do not.");
  } else {
    notes.push('The column types above are saved in the file. Check them first: they were worked out from the values.');
  }
  const huge = table.columns.filter((c) => ['HUGEINT', 'UHUGEINT'].includes(baseName(c.type))).map((c) => c.name);
  if (huge.length > 0) notes.push(`${nameList(huge)} ${huge.length === 1 ? 'is' : 'are'} written as DECIMAL(38,0), which keeps every digit. A longer number stops the conversion.`);
  return notes;
}
