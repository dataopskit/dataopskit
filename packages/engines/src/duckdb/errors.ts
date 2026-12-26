export type EngineErrorCode =
  /** The caller cancelled the query (AbortSignal or cancel()). The engine restarted. */
  | 'CANCELLED'
  /** The query ran past its time limit. The engine restarted. */
  | 'TIMEOUT'
  /** DuckDB rejected the statement (syntax, catalog, lockdown, out of memory, …). */
  | 'QUERY_FAILED'
  /** The engine could not start or lock down, or its worker crashed. */
  | 'ENGINE_FAILED'
  /** close() was called. */
  | 'ENGINE_CLOSED'
  /** A caller passed something the engine refuses (bad file type, bad limit). */
  | 'INVALID_ARGUMENT';

/** The only error type the engine rejects with. Tools map `code` to a Diagnostic (D-015). */
export class EngineError extends Error {
  readonly code: EngineErrorCode;

  constructor(code: EngineErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'EngineError';
    this.code = code;
  }
}

/** First line of an error message, without DuckDB's stack trace. */
export function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n')[0]?.trim() ?? '';
}

const DUCKDB_SQL_ERROR = /^[A-Z][a-zA-Z ]+ Error:/;
const FATAL_RANGE_MESSAGE = /memory|allocat|wasm|grow/i;
const FATAL_ABORT_MESSAGE = /^(?:Aborted\(|Cannot enlarge memory|std::bad_alloc\b)/;

/**
 * True when an error came from a WebAssembly trap, Emscripten abort or WASM memory-growth
 * failure. DuckDB's worker catches these inside `onMessage` and sends them back as an ERROR
 * reply instead of firing `worker.onerror`, so the caller must detect them and discard the
 * poisoned worker. Normal DuckDB SQL errors (including `Out of Memory Error:` from
 * `memory_limit`, or any `Binder Error:` / `Invalid Input Error:` whose text mentions words
 * like "unreachable") leave the worker healthy and return false.
 */
export function isFatalWorkerError(error: unknown): boolean {
  if (typeof WebAssembly !== 'undefined' && error instanceof WebAssembly.RuntimeError) return true;
  if (!(error instanceof Error)) return false;
  if (error.name === 'RuntimeError') return true;
  if (DUCKDB_SQL_ERROR.test(error.message)) return false;
  if ((error instanceof RangeError || error.name === 'RangeError') && FATAL_RANGE_MESSAGE.test(error.message)) {
    return true;
  }
  return FATAL_ABORT_MESSAGE.test(error.message);
}

/** Wraps an unknown worker error as ENGINE_FAILED if it broke the WASM instance, else QUERY_FAILED. */
export function toEngineError(error: unknown): EngineError {
  if (error instanceof EngineError) return error;
  const code: EngineErrorCode = isFatalWorkerError(error) ? 'ENGINE_FAILED' : 'QUERY_FAILED';
  return new EngineError(code, firstLine(error), { cause: error });
}
