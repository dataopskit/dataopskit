/**
 * DuckDBEngine: the browser QueryEngine (D-016) for Data Studio lite.
 *
 * - One locked DuckDB-WASM worker at a time (lockdown.ts). Nothing runs on a worker
 *   before its lockdown has succeeded and been read back.
 * - Operations run one at a time, in order.
 * - Cancel and the time limit are enforced from outside the worker: the busy worker is
 *   terminated, a new one boots and locks down, and only then are the user's files
 *   registered again, at the same /user/ paths.
 */
import type { QueryEngine, QueryOptions, QueryResult, RegisteredFile } from '@dataopskit/core';
import { EngineError, firstLine, isFatalWorkerError, toEngineError } from './errors.ts';
import {
  EXPORT_FORMATS,
  assertFiniteJson,
  copyStatement,
  csvSelect,
  describeStatement,
  exportPath,
  exportSpec,
  parquetSelect,
  type ExportedFile,
  type ExportFormat,
  type ExportQueryOptions,
} from './export.ts';
import { userFilePath } from './files.ts';
import {
  DEFAULT_MEMORY_LIMIT,
  resolveExtensionRepository,
  validateStartupConfig,
  type StartupConfig,
} from './lockdown.ts';
import { DUCKDB_EXTENSIONS, DUCKDB_PINS, DUCKDB_WASM_BYTES, DUCKDB_WASM_PATH, DUCKDB_WORKER_PATH } from './pins.ts';
import type { EngineProgress } from './progress.ts';
import type { BootConfig, BootTimings, EngineInstance, FileRecord, InstanceFactory } from './instance.ts';

export const DEFAULT_QUERY_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_ROWS = 10_000;
export const MAX_ROWS_LIMIT = 1_000_000;
export const MAX_TIMEOUT_MS = 10 * 60_000;
export const BOOT_TIMEOUT_MS = 60_000;

export interface DuckDBEngineOptions {
  /** Origin the engine files are served from. Defaults to the page's own origin. */
  origin?: string;
  /** DuckDB memory_limit, set before the lock. Default "1GB". */
  memoryLimit?: string;
  /** Default per-query time limit. */
  timeoutMs?: number;
  /** Default row cap for query results. */
  maxRows?: number;
  /** Test hook: same-origin extension repository path. Production uses the pinned /duckdb/ext. */
  extensionRepositoryPath?: string;
  /**
   * Download and start progress until the engine first starts (#188); restarts don't report.
   * Called during ready() only: creating an engine fetches nothing.
   */
  onProgress?: (progress: EngineProgress) => void;
  /** Test hook: replaces the worker boot. */
  boot?: InstanceFactory;
  /** Test hook: wraps Worker creation. */
  createWorker?: (url: string) => Worker;
}

export type EngineState = 'idle' | 'starting' | 'ready' | 'failed' | 'closed';

const loadBrowserBoot: InstanceFactory = async (config) => (await import('./instance.ts')).bootDuckDB(config);

function checkInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new EngineError('INVALID_ARGUMENT', `${name} must be an integer from ${min} to ${max}.`);
  }
  return value;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new EngineError('ENGINE_FAILED', message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export class DuckDBEngine implements QueryEngine {
  private readonly boot: InstanceFactory;
  private readonly bootConfig: BootConfig;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxRows: number;
  private readonly files = new Map<string, FileRecord>();
  private sequence = 0;
  private exportSequence = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private instance: EngineInstance | null = null;
  private booting: Promise<EngineInstance> | null = null;
  /** Stops the boot in flight, if any: on its timeout or on close() (#5). */
  private stopBoot: AbortController | null = null;
  private bootCount = 0;
  private closed = false;
  private failure: EngineError | null = null;
  private interruptActive: ((error: EngineError) => void) | null = null;
  private lastTimings: BootTimings | null = null;
  private readonly onProgress: ((progress: EngineProgress) => void) | undefined;
  private started = false;

  constructor(options: DuckDBEngineOptions = {}) {
    const origin = options.origin ?? globalThis.location?.origin;
    if (!origin) throw new EngineError('INVALID_ARGUMENT', 'DuckDBEngine needs an origin to load its files from.');
    const startup: StartupConfig = {
      extensionRepository: resolveExtensionRepository(
        origin,
        options.extensionRepositoryPath ?? DUCKDB_PINS.extensions.repositoryPath,
      ),
      extensions: DUCKDB_EXTENSIONS,
      memoryLimit: options.memoryLimit ?? DEFAULT_MEMORY_LIMIT,
    };
    validateStartupConfig(startup);
    const base = new URL(origin).origin;
    this.bootConfig = {
      workerUrl: new URL(DUCKDB_WORKER_PATH, base).href,
      wasmUrl: new URL(DUCKDB_WASM_PATH, base).href,
      wasmBytes: DUCKDB_WASM_BYTES,
      startup,
      ...(options.createWorker ? { createWorker: options.createWorker } : {}),
    };
    this.boot = options.boot ?? loadBrowserBoot;
    this.onProgress = options.onProgress;
    this.defaultTimeoutMs = checkInteger('timeoutMs', options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS, 1, MAX_TIMEOUT_MS);
    this.defaultMaxRows = checkInteger('maxRows', options.maxRows ?? DEFAULT_MAX_ROWS, 0, MAX_ROWS_LIMIT);
  }

  /** idle → starting → ready; failed if the last boot failed; closed after close(). */
  get state(): EngineState {
    if (this.closed) return 'closed';
    if (this.instance) return 'ready';
    if (this.booting) return 'starting';
    return this.failure ? 'failed' : 'idle';
  }

  /** How many workers have been booted (1 after the first start, +1 per restart). */
  get generation(): number {
    return this.bootCount;
  }

  /** Timings of the last successful boot. */
  get timings(): BootTimings | null {
    return this.lastTimings;
  }

  /** The URLs and startup settings this engine uses (for diagnostics and tests). */
  get config(): Readonly<BootConfig> {
    return this.bootConfig;
  }

  /**
   * Starts the engine if needed and resolves once it is locked down.
   * UIs keep every engine action disabled until this resolves.
   */
  async ready(): Promise<void> {
    await this.ensureInstance();
  }

  registerFile(name: string, data: File | Uint8Array): Promise<RegisteredFile> {
    let record: FileRecord;
    try {
      record = this.makeRecord(name, data);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.enqueue(async () => {
      const instance = await this.ensureInstance();
      this.files.set(record.path, record);
      try {
        await Promise.race([instance.register(record), instance.crashed]);
      } catch (error) {
        this.files.delete(record.path);
        const engineError =
          error instanceof EngineError
            ? error
            : new EngineError(
                isFatalWorkerError(error) ? 'ENGINE_FAILED' : 'QUERY_FAILED',
                `Could not register ${record.name}: ${firstLine(error)}`,
                { cause: error },
              );
        if (engineError.code === 'ENGINE_FAILED') this.discard(instance);
        throw engineError;
      }
      return { path: record.path, name: record.name, size: record.size };
    });
  }

  /** Forgets a registered file. Unknown paths are ignored. */
  removeFile(path: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.files.delete(path)) return;
      const instance = this.instance;
      if (instance) await Promise.race([instance.drop(path), instance.crashed]);
    });
  }

  /** Files currently registered, in registration order. */
  listFiles(): RegisteredFile[] {
    return [...this.files.values()].map(({ path, name, size }) => ({ path, name, size }));
  }

  query(sql: string, opts: QueryOptions = {}): Promise<QueryResult> {
    let maxRows: number;
    let timeoutMs: number;
    try {
      if (typeof sql !== 'string' || sql.trim() === '') {
        throw new EngineError('INVALID_ARGUMENT', 'SQL must be a non-empty string.');
      }
      maxRows = checkInteger('maxRows', opts.maxRows ?? this.defaultMaxRows, 0, MAX_ROWS_LIMIT);
      timeoutMs = checkInteger('timeoutMs', opts.timeoutMs ?? this.defaultTimeoutMs, 1, MAX_TIMEOUT_MS);
    } catch (error) {
      return Promise.reject(error);
    }
    const { signal } = opts;
    return this.enqueue(() => this.interruptible((instance) => instance.run(sql, maxRows), timeoutMs, signal), signal);
  }

  /**
   * Writes the full result of `select` as a CSV, JSON, NDJSON or Parquet file inside the locked
   * engine and returns its bytes (issue #58). The file goes to a generated path under /user/, the
   * only directory the lockdown allows, and is dropped once read. The caller passes one SELECT it
   * has already checked; the COPY around it and the path are fixed, and `file` picks the CSV
   * delimiter and header or the Parquet codec from closed lists (export.ts).
   * Same queue, time limit and cancel as query().
   */
  exportQuery(select: string, format: ExportFormat, opts: ExportQueryOptions = {}): Promise<ExportedFile> {
    let timeoutMs: number;
    let path: string;
    try {
      if (!EXPORT_FORMATS.includes(format)) throw new EngineError('INVALID_ARGUMENT', `Unknown export format: ${String(format)}`);
      if (typeof select !== 'string' || select.trim() === '') {
        throw new EngineError('INVALID_ARGUMENT', 'The export needs a SELECT.');
      }
      timeoutMs = checkInteger('timeoutMs', opts.timeoutMs ?? this.defaultTimeoutMs, 1, MAX_TIMEOUT_MS);
      path = exportPath(this.exportSequence + 1, format);
      copyStatement(select, path, format, opts.file); // validates before anything is queued
      this.exportSequence += 1;
    } catch (error) {
      return Promise.reject(
        error instanceof EngineError ? error : new EngineError('INVALID_ARGUMENT', firstLine(error), { cause: error }),
      );
    }
    const { signal } = opts;
    const file = { ...opts.file }; // as validated: a later change by the caller has no effect
    const { mime, extension } = exportSpec(format);
    return this.enqueue(async () => {
      const { bytes, rows } = await this.interruptible(async (instance) => {
        let written = select;
        if (format === 'parquet' || format === 'csv') {
          const described = await instance.run(describeStatement(select), 100_000);
          const columns = described.rows.map((r) => ({ name: String(r.column_name), type: String(r.column_type) }));
          try {
            written = format === 'parquet' ? parquetSelect(select, columns) : csvSelect(select, columns);
          } catch (error) {
            throw new EngineError('INVALID_ARGUMENT', firstLine(error), { cause: error });
          }
        }
        return instance.copyOut(copyStatement(written, path, format, file), path);
      }, timeoutMs, signal);
      try {
        assertFiniteJson(format, bytes);
      } catch (error) {
        throw new EngineError('INVALID_ARGUMENT', firstLine(error), { cause: error });
      }
      return { format, bytes, rows, mime, extension };
    }, signal);
  }

  /** Cancels the running query, if any. The engine restarts; queued work continues after it. */
  cancel(): void {
    this.interruptActive?.(new EngineError('CANCELLED', 'Query cancelled.'));
  }

  /** Stops the worker and refuses further work. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.interruptActive?.(new EngineError('ENGINE_CLOSED', 'Engine closed.'));
    // A boot still in flight terminates its worker rather than finishing for nobody.
    this.stopBoot?.abort();
    const instance = this.instance;
    this.instance = null;
    this.booting = null;
    instance?.dispose();
    this.files.clear();
  }

  // -------------------------------------------------------------------------

  private makeRecord(name: string, data: File | Uint8Array): FileRecord {
    if (typeof name !== 'string') throw new EngineError('INVALID_ARGUMENT', 'File name must be a string.');
    const sequence = this.sequence + 1;
    if (data instanceof Uint8Array) {
      this.sequence = sequence;
      // The engine keeps its own copy: the caller may reuse or transfer theirs.
      return { path: userFilePath(sequence, name), name, size: data.byteLength, bytes: data.slice() };
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      this.sequence = sequence;
      return { path: userFilePath(sequence, name), name, size: data.size, blob: data };
    }
    // Writable File System Access handles and anything else are refused (Q-013 rule 4).
    throw new EngineError('INVALID_ARGUMENT', 'Only a File, Blob or Uint8Array can be registered.');
  }

  private enqueue<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = async () => {
      if (this.closed) throw new EngineError('ENGINE_CLOSED', 'Engine closed.');
      if (signal?.aborted) throw new EngineError('CANCELLED', 'Query cancelled.');
      return op();
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private ensureInstance(): Promise<EngineInstance> {
    if (this.closed) return Promise.reject(new EngineError('ENGINE_CLOSED', 'Engine closed.'));
    if (this.instance) return Promise.resolve(this.instance);
    if (!this.booting) {
      const booting = this.bootFresh();
      this.booting = booting;
      booting.then(
        (instance) => {
          if (this.booting === booting) {
            this.booting = null;
            this.instance = instance;
            this.failure = null;
          }
        },
        (error: unknown) => {
          if (this.booting === booting) {
            this.booting = null;
            this.failure = error instanceof EngineError ? error : new EngineError('ENGINE_FAILED', firstLine(error));
          }
        },
      );
    }
    return this.booting;
  }

  private async bootFresh(): Promise<EngineInstance> {
    this.bootCount += 1;
    let instance: EngineInstance;
    const stop = new AbortController();
    this.stopBoot = stop;
    const config = {
      ...this.bootConfig,
      ...(!this.started && this.onProgress ? { onProgress: this.onProgress } : {}),
      signal: stop.signal,
    };
    const booting = this.boot(config);
    try {
      instance = await withTimeout(booting, BOOT_TIMEOUT_MS, 'Engine did not start in time.');
      this.started = true;
    } catch (error) {
      // A boot that timed out (or was stopped by close()) must not leave a worker and its WASM
      // instance behind (#5): tell it to stop, and dispose of it if it finishes anyway.
      stop.abort();
      booting.then(
        (late) => late.dispose(),
        () => undefined,
      );
      if (this.closed) throw new EngineError('ENGINE_CLOSED', 'Engine closed.');
      throw error instanceof EngineError
        ? error
        : new EngineError('ENGINE_FAILED', `Engine failed to start: ${firstLine(error)}`, { cause: error });
    } finally {
      if (this.stopBoot === stop) this.stopBoot = null;
    }
    try {
      // The lockdown is complete inside boot(); only now do user files come back.
      for (const record of this.files.values()) {
        await Promise.race([instance.register(record), instance.crashed]);
      }
    } catch (error) {
      instance.dispose();
      throw new EngineError('ENGINE_FAILED', `Could not restore files after restart: ${firstLine(error)}`, { cause: error });
    }
    if (this.closed) {
      instance.dispose();
      throw new EngineError('ENGINE_CLOSED', 'Engine closed.');
    }
    instance.crashed.catch(() => this.discard(instance));
    this.lastTimings = instance.timings;
    return instance;
  }

  /** Throws away a worker and boots a replacement in the background. */
  private discard(instance: EngineInstance): void {
    instance.dispose();
    if (this.instance === instance) this.instance = null;
    if (!this.closed && !this.booting) this.ensureInstance().catch(() => undefined);
  }

  /** Runs one operation on the worker, under the time limit and cancel, restarting the worker if it is interrupted. */
  private async interruptible<T>(work: (instance: EngineInstance) => Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    const instance = await this.ensureInstance();
    // Aborted while waiting for the engine: the worker never saw it, so no restart is needed.
    if (signal?.aborted) throw new EngineError('CANCELLED', 'Query cancelled.');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const interrupted = new Promise<never>((_, reject) => {
      this.interruptActive = reject;
      timer = setTimeout(
        () => reject(new EngineError('TIMEOUT', `Query stopped after ${timeoutMs} ms (time limit).`)),
        timeoutMs,
      );
      if (signal) {
        onAbort = () => reject(new EngineError('CANCELLED', 'Query cancelled.'));
        signal.addEventListener('abort', onAbort, { once: true });
        // It may have been aborted while this query waited for the engine to start.
        if (signal.aborted) onAbort();
      }
    });
    const running = work(instance);
    running.catch(() => undefined);
    try {
      return await Promise.race([running, interrupted, instance.crashed]);
    } catch (error) {
      const engineError = toEngineError(error);
      if (engineError.code !== 'QUERY_FAILED' && engineError.code !== 'INVALID_ARGUMENT') {
        // The worker may still be busy or its WASM instance broken: never reuse it.
        this.discard(instance);
      }
      throw engineError;
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      this.interruptActive = null;
    }
  }
}
