/**
 * First-start progress for the UI (#188). The engine reports it only until its first successful
 * start: later restarts (cancel, time limit, crash) reuse the browser's copy of the files.
 * Pure, so the label and the percentage are unit tested without a worker.
 */

export type EngineProgress =
  /** DuckDB is fetching its WASM file. `loaded` counts decoded bytes; `total` is the pinned decoded size. */
  | { phase: 'download'; loaded: number; total: number }
  /** The WASM file is in; the engine is opening and locking down. */
  | { phase: 'starting' };

/**
 * What a first visit downloads: the WASM file (4.95 MiB as Brotli), the Parquet and JSON
 * extensions (0.48 and 0.12 MiB) and the worker script, as `npm run build` reports them.
 */
export const ENGINE_DOWNLOAD_SIZE = 'about 6 MB';

/**
 * Whole percent of the download, 0 to 100. Measured against the decoded size, because DuckDB
 * counts decoded bytes while Content-Length counts compressed ones; clamped so a wrong total
 * can never show more than 100.
 */
export function downloadPercent(loaded: number, total: number): number {
  if (!(total > 0) || !(loaded > 0)) return 0;
  return Math.min(100, Math.floor((loaded / total) * 100));
}

/** The status line for a progress report. The percentage is shown by the progress bar beside it. */
export function progressMessage(progress: EngineProgress): string {
  return progress.phase === 'download'
    ? `Downloading the local query engine (${ENGINE_DOWNLOAD_SIZE})…`
    : 'Starting the local engine…';
}
