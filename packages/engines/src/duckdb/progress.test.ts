import { describe, expect, it } from 'vitest';
import { DUCKDB_WASM_BYTES } from './pins.ts';
import { downloadPercent, ENGINE_DOWNLOAD_SIZE, progressMessage } from './progress.ts';

describe('engine download progress (#188)', () => {
  it('counts whole percent of the decoded size', () => {
    expect(downloadPercent(0, 1000)).toBe(0);
    expect(downloadPercent(625, 1000)).toBe(62);
    expect(downloadPercent(999, 1000)).toBe(99);
    expect(downloadPercent(1000, 1000)).toBe(100);
  });

  it('never goes past 100 or below 0, even with compressed or missing totals', () => {
    // Content-Length would be the compressed size: decoded bytes overshoot it about sevenfold.
    expect(downloadPercent(34_000_000, 5_000_000)).toBe(100);
    expect(downloadPercent(500, 0)).toBe(0);
    expect(downloadPercent(-1, 1000)).toBe(0);
    expect(downloadPercent(Number.NaN, 1000)).toBe(0);
  });

  it('measures against the pinned decoded WASM size', () => {
    expect(DUCKDB_WASM_BYTES).toBeGreaterThan(30_000_000);
    expect(downloadPercent(DUCKDB_WASM_BYTES / 2, DUCKDB_WASM_BYTES)).toBe(50);
  });

  it('says what is downloading and how big it is, then that the engine is starting', () => {
    expect(progressMessage({ phase: 'download', loaded: 1, total: 2 })).toBe(
      `Downloading the local query engine (${ENGINE_DOWNLOAD_SIZE})…`,
    );
    expect(progressMessage({ phase: 'starting' })).toBe('Starting the local engine…');
  });
});
