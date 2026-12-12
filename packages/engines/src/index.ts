export type { QueryColumn, QueryEngine, QueryOptions, QueryResult, RegisteredFile } from '@dataopskit/core';

export {
  DuckDBEngine,
  DEFAULT_MAX_ROWS,
  DEFAULT_QUERY_TIMEOUT_MS,
  type DuckDBEngineOptions,
  type EngineState,
} from './duckdb/engine.ts';
export { EngineError, type EngineErrorCode } from './duckdb/errors.ts';
export {
  EXPORT_COMPRESSIONS,
  EXPORT_DELIMITERS,
  EXPORT_FORMATS,
  exportSpec,
  NonFiniteJsonError,
  type ExportCompression,
  type ExportDelimiter,
  type ExportedFile,
  type ExportFileOptions,
  type ExportFormat,
  type ExportQueryOptions,
} from './duckdb/export.ts';
export { DEFAULT_MEMORY_LIMIT, USER_DIR, startupStatements } from './duckdb/lockdown.ts';
export {
  DUCKDB_EXTENSIONS,
  DUCKDB_PINS,
  DUCKDB_WASM_BYTES,
  DUCKDB_WASM_PATH,
  DUCKDB_WORKER_PATH,
  engineAssetPaths,
  extensionPath,
  type DuckDBPins,
} from './duckdb/pins.ts';
export { downloadPercent, ENGINE_DOWNLOAD_SIZE, progressMessage, type EngineProgress } from './duckdb/progress.ts';
