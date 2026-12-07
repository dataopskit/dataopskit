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
