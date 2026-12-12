// The engine's worker entry: the pinned DuckDB worker, plus a report when its download fails (#129).
//
// DuckDB starts compiling the WASM file and never handles a failure, so a 404, a blocked request or
// a dropped connection left the page waiting for the 60-second start limit. The pinned file is never
// edited: this entry watches the one call that loads the WASM file, then runs the pinned script.
import { trustedScriptURL } from '@dataopskit/core/trusted-types';
import { DUCKDB_WORKER_PATH } from './pins.ts';
import { reportFailedCompile } from './wasm-failure.ts';

declare function importScripts(...urls: string[]): void;

// Thrown outside any promise, so the page's Worker gets an `error` event (instance.ts).
reportFailedCompile(WebAssembly, (error) => {
  setTimeout(() => {
    throw error;
  });
});
importScripts(trustedScriptURL(new URL(DUCKDB_WORKER_PATH, globalThis.location.origin)) as unknown as string);
