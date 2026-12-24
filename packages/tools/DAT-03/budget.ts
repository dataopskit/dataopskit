/**
 * Several files open together in Data Studio (issue #8): "input" plus up to MAX_EXTRA_TABLES more,
 * which SQL Studio (SQL-04) imports as named tables for JOIN and UNION. Each file keeps Data
 * Studio's own limits (FILE_LIMITS, PARQUET_DATA_LIMIT). All of them together may hold at most
 * STUDIO_COMBINED_LIMIT of data, counted as DAT-07 and DAT-18 count it: CSV and JSON by file size,
 * Parquet by its data uncompressed (from its footer). They all share the engine's 1 GB of memory,
 * and a JOIN needs room beside them. spec.md, "Several files", has the measurements.
 */
import type { QueryEngine } from '@dataopskit/core';
import {
  formatLimit,
  formatSize,
  importFile,
  inputSize,
  PARQUET_DATA_LIMIT,
  prepareImport,
  releaseTable,
  type DataDiagnostic,
  type ImportedTable,
  type ImportOutcome,
  type InputFile,
  type PrepareOutcome,
  type PreparedImport,
} from './logic.ts';
import { scanInProcess, type Scanner } from './scan.ts';

const MiB = 1024 * 1024;

/** The most data every open file may hold together, "input" included. */
export const STUDIO_COMBINED_LIMIT = 256 * MiB;
/** Tables SQL Studio may open beside "input": four files in all. */
export const MAX_EXTRA_TABLES = 3;

/** The Limits box line (spec.md quotes it). */
export const STUDIO_TABLES_LIMITS = `SQL Studio can open up to ${MAX_EXTRA_TABLES} more files as named tables beside "input", ${MAX_EXTRA_TABLES + 1} in all. Each follows the limits above, and together they may hold up to ${formatLimit(STUDIO_COMBINED_LIMIT)} of data: CSV and JSON by file size, Parquet by its data uncompressed. A file that would pass that is refused before it is read.`;

/** What a table holds in the engine: its data size (Parquet uncompressed), else its file size. */
export function heldBytes(table: Pick<ImportedTable, 'dataBytes' | 'file'>): number {
  return table.dataBytes ?? table.file.size;
}

/** The FILE_LIMIT diagnostic when the open files together would hold too much. */
export function combinedLimitDiagnostic(total: number | null): DataDiagnostic {
  const size = total === null ? `more than ${formatLimit(STUDIO_COMBINED_LIMIT)}` : formatSize(total);
  return {
    level: 'error',
    code: 'FILE_LIMIT',
    message: `With this file, the open files would hold ${size} of data. The file tools hold up to ${formatLimit(STUDIO_COMBINED_LIMIT)} across all open files when more than one is open (CSV and JSON by file size, Parquet by its data uncompressed), because they share the engine's memory. Nothing was read. Remove a table, or use a sample or a partition of the file.`,
  };
}

/**
 * The checks before the engine for one more file: the combined limit by file size (a lower bound
 * for Parquet), then DAT-03's own (size limit, format, CSV/JSON scan). `otherBytes` is what the
 * files already open hold.
 */
export async function prepareTable(
  input: InputFile,
  otherBytes: number,
  options: { signal?: AbortSignal } = {},
  scan: Scanner = scanInProcess,
): Promise<PrepareOutcome> {
  const size = inputSize(input);
  if (size + otherBytes > STUDIO_COMBINED_LIMIT) return { ok: false, diagnostics: [combinedLimitDiagnostic(size + otherBytes)] };
  return prepareImport(input, { delimiter: 'auto', signal: options.signal }, scan);
}

/**
 * Imports one file as `relation`, after prepareTable. A Parquet file may hold at most what the
 * combined limit leaves; that is read from its footer, before any record. As in DAT-07's importSide.
 */
export async function importTable(
  engine: QueryEngine,
  relation: string,
  input: InputFile,
  otherBytes: number,
  options: { signal?: AbortSignal; prepared?: PreparedImport } = {},
): Promise<ImportOutcome> {
  const room = STUDIO_COMBINED_LIMIT - otherBytes;
  if (room <= 0) return { ok: false, diagnostics: [combinedLimitDiagnostic(otherBytes + inputSize(input))] };
  const parquetDataLimit = Math.min(PARQUET_DATA_LIMIT, room);
  const outcome = await importFile(engine, input, { relation, signal: options.signal, prepared: options.prepared, parquetDataLimit });
  if (!outcome.ok) {
    const overCombined = parquetDataLimit < PARQUET_DATA_LIMIT && outcome.diagnostics.some((d) => d.code === 'FILE_LIMIT' && /once uncompressed/.test(d.message));
    return overCombined ? { ok: false, diagnostics: [combinedLimitDiagnostic(null)] } : outcome;
  }
  const held = heldBytes(outcome.table);
  if (held + otherBytes > STUDIO_COMBINED_LIMIT) {
    await releaseTable(engine, outcome.table);
    return { ok: false, diagnostics: [combinedLimitDiagnostic(held + otherBytes)] };
  }
  return outcome;
}
