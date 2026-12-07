import { USER_DIR } from './lockdown.ts';

const MAIN_EXTENSION = /\.([a-z0-9]{1,12})$/;
const COMPRESSION_EXTENSION = /\.([a-z0-9]{1,12})\.(gz|zst|zstd)$/;

/**
 * Keeps only a safe, lowercase file extension from the user's file name, so DuckDB can still
 * detect the format ("orders.parquet" → ".parquet", "log.CSV.gz" → ".csv.gz").
 * Nothing else from the name reaches a path or SQL.
 */
export function safeExtension(name: string): string {
  const lower = name.trim().toLowerCase();
  const compressed = COMPRESSION_EXTENSION.exec(lower);
  if (compressed) return `.${compressed[1]}.${compressed[2]}`;
  const main = MAIN_EXTENSION.exec(lower);
  return main ? `.${main[1]}` : '';
}

/**
 * Engine path for the n-th registered file: always under /user/, always generated.
 * The same path is reused when the engine restarts, so tool SQL keeps working.
 */
export function userFilePath(sequence: number, originalName: string): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error(`Invalid file sequence: ${sequence}`);
  }
  return `${USER_DIR}f${sequence}${safeExtension(originalName)}`;
}

const GENERATED_PATH = /^\/user\/f[1-9][0-9]*(\.[a-z0-9]{1,12}){0,2}$/;

export function isGeneratedUserPath(path: string): boolean {
  return GENERATED_PATH.test(path);
}
