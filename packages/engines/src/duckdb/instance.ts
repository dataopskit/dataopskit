/**
 * One DuckDB-WASM worker, booted and locked. engine.ts owns its lifetime: it throws an
 * instance away on cancel, timeout or crash, and boots a new one.
 * Browser only (Web Worker + AsyncDuckDB); loaded lazily by engine.ts.
 */
import type { RecordBatch, Schema } from 'apache-arrow';
import {
  AsyncDuckDB,
  DuckDBDataProtocol,
  VoidLogger,
  type AsyncDuckDBConnection,
} from '@duckdb/duckdb-wasm';
import type { QueryResult } from '@dataopskit/core';
import { trustedWorker } from '@dataopskit/core/trusted-types';
import bootWorkerUrl from './boot.worker.ts?worker&url';
import { batchRows, schemaColumns, schemaNeedsDescribe } from './arrow.ts';
import { EngineError, firstLine, toEngineError } from './errors.ts';
import { copiedRows } from './export.ts';
import type { EngineProgress } from './progress.ts';
import { LOCK_CHECK_SQL, lockProblems, startupStatements, type LockCheckRow, type StartupConfig } from './lockdown.ts';

export interface FileRecord {
  path: string;
  name: string;
  size: number;
  /** The engine's own copy. Copied again for each registration, because registration transfers it. */
  bytes?: Uint8Array;
  /** A File or Blob from a picker or a drop. Read-only (Q-013 rule 4). */
  blob?: Blob;
}

export interface BootConfig {
  workerUrl: string;
  wasmUrl: string;
  startup: StartupConfig;
  /** Decoded size of the WASM file (pins.ts), the total the download progress measures against. */
  wasmBytes?: number;
  /** Download and start progress (#188). Errors it throws are ignored: it can't stop a boot. */
  onProgress?: (progress: EngineProgress) => void;
  /**
   * Tests may wrap Worker creation; production runs boot.worker.ts, which loads the pinned script
   * and reports a failed download (#129), through the Trusted Types policy (#115). A replacement
   * must use the policy too, or the enforced CSP blocks it.
   */
  createWorker?: (url: string) => Worker;
  /**
   * Aborted when the engine gives up on this boot: it timed out, or the engine was closed (#5).
   * The boot then stops at its next step and terminates its worker, WASM instance and all.
   */
  signal?: AbortSignal;
}

export interface BootTimings {
  instantiateMs: number;
  lockdownMs: number;
  totalMs: number;
}

export interface EngineInstance {
  run(sql: string, maxRows: number): Promise<QueryResult>;
  /**
   * Runs one COPY … TO `path` (export.ts builds it) into an empty in-memory buffer registered at
   * `path`, returns the bytes and the row count, and drops the buffer.
   */
  copyOut(statement: string, path: string): Promise<{ bytes: Uint8Array; rows: number }>;
  register(file: FileRecord): Promise<void>;
  drop(path: string): Promise<void>;
  /** Rejects with ENGINE_FAILED if the worker reports an error. Never resolves. */
  readonly crashed: Promise<never>;
  readonly timings: BootTimings;
  dispose(): void;
}

export type InstanceFactory = (config: BootConfig) => Promise<EngineInstance>;

export interface StreamableReader extends AsyncIterable<RecordBatch> {
  readonly schema: Schema;
  open(): Promise<unknown>;
}

export interface StreamableConnection {
  send(sql: string, allowStreamResult?: boolean): Promise<StreamableReader>;
  query(sql: string): Promise<{ toArray(): Array<{ toJSON(): unknown }> }>;
  cancelSent(): Promise<unknown>;
}

/**
 * Streams a query up to `maxRows` rows, cancelling the pending stream in DuckDB whenever the
 * reader is not drained to completion — including when `reader.open()` or batch reading throws.
 */
export async function runStreamedQuery(conn: StreamableConnection, sql: string, maxRows: number): Promise<QueryResult> {
  try {
    // Streamed, so a preview never materialises the whole result in the worker.
    const reader = await conn.send(sql, true);
    let schema: Schema;
    const rows: Record<string, unknown>[] = [];
    const buffered: Array<{ batch: RecordBatch; take: number }> = [];
    let columns: QueryResult['columns'] | null = null;
    let taken = 0;
    let truncated = false;
    let drained = false;
    let failed = false;
    try {
      // The schema is read with the first message, so open the reader before using it.
      await reader.open();
      schema = reader.schema;
      columns = schemaNeedsDescribe(schema) ? null : schemaColumns(schema);
      for await (const batch of reader) {
        if (batch.numRows === 0) continue;
        const room = maxRows - taken;
        if (room <= 0 || batch.numRows > room) {
          if (room > 0) {
            if (columns) rows.push(...batchRows(batch, columns, room));
            else buffered.push({ batch, take: room });
            taken += room;
          }
          truncated = true;
          break;
        }
        if (columns) rows.push(...batchRows(batch, columns, batch.numRows));
        else buffered.push({ batch, take: batch.numRows });
        taken += batch.numRows;
      }
      drained = !truncated;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (!drained) {
        if (failed) await conn.cancelSent().catch(() => undefined);
        else await conn.cancelSent();
      }
    }
    if (columns) return { columns, rows, rowCount: rows.length, truncated };
    let describedTypes: string[] | undefined;
    try {
      const desc = await conn.query(`DESCRIBE ${sql.trim().replace(/;+\s*$/, '')}`);
      const types = desc.toArray().map((r) => String((r.toJSON() as { column_type?: unknown }).column_type ?? ''));
      if (types.length === schema.fields.length) describedTypes = types;
    } catch {
      // Non-describable statement: fall back to Arrow schema metadata alone.
    }
    const mapColumns = schemaColumns(schema, describedTypes);
    for (const { batch, take } of buffered) rows.push(...batchRows(batch, mapColumns, take, describedTypes));
    return { columns: mapColumns, rows, rowCount: rows.length, truncated };
  } catch (error) {
    throw toEngineError(error);
  }
}

export const bootDuckDB: InstanceFactory = async (config) => {
  const t0 = performance.now();
  const worker = config.createWorker ? config.createWorker(config.workerUrl) : trustedWorker(bootWorkerUrl);
  let rejectCrash: (error: EngineError) => void = () => {};
  const crashed = new Promise<never>((_, reject) => {
    rejectCrash = reject;
  });
  crashed.catch(() => {});
  let downloading = true;
  // A boot the engine gave up on stops at its next step, and the catch below terminates the worker.
  const stopped = new Promise<never>((_, reject) => {
    const stop = () => reject(new EngineError('ENGINE_FAILED', 'Engine start was stopped.'));
    if (config.signal?.aborted) stop();
    else config.signal?.addEventListener('abort', stop, { once: true });
  });
  stopped.catch(() => {});
  const onError = (event: ErrorEvent | MessageEvent) => {
    const message = 'message' in event && typeof event.message === 'string' ? event.message : 'worker error';
    rejectCrash(
      downloading && !/memory|allocat/i.test(message)
        ? new EngineError('ENGINE_FAILED', 'The query engine could not be downloaded. Check your connection, then try again.', { cause: event })
        : new EngineError('ENGINE_FAILED', `DuckDB worker stopped: ${message}`),
    );
  };
  worker.addEventListener('error', onError);
  worker.addEventListener('messageerror', onError);

  const db = new AsyncDuckDB(new VoidLogger(), worker);
  const dispose = () => {
    worker.removeEventListener('error', onError);
    worker.removeEventListener('messageerror', onError);
    worker.terminate();
    db.detach();
  };
  const step = <T>(promise: Promise<T>) => Promise.race([promise, crashed, stopped]);
  const report = (progress: EngineProgress) => {
    try {
      config.onProgress?.(progress);
    } catch {
      // A UI callback must never stop the engine.
    }
  };
  const total = config.wasmBytes ?? 0;

  let conn: AsyncDuckDBConnection;
  let instantiateMs = 0;
  try {
    report({ phase: 'download', loaded: 0, total });
    // DuckDB counts decoded bytes as the WASM file streams in. It reports only after a pause of
    // 20 ms or more between chunks, so a download can also finish with no report at all: the UI
    // shows an indeterminate bar until the first one (#188).
    await step(
      db.instantiate(
        config.wasmUrl,
        null,
        config.onProgress ? (p) => report({ phase: 'download', loaded: p.bytesLoaded, total }) : undefined,
      ),
    );
    downloading = false;
    report({ phase: 'starting' });
    await step(
      db.open({
        path: ':memory:',
        allowUnsignedExtensions: false,
        arrowLosslessConversion: true,
        query: {
          castBigIntToDouble: false,
          castDecimalToDouble: false,
          castTimestampToDate: false,
          castDurationToTime64: false,
        },
        filesystem: { reliableHeadRequests: false, allowFullHTTPReads: false, forceFullHTTPReads: false },
        opfs: { fileHandling: 'manual' },
      }),
    );
    conn = await step(db.connect());
    instantiateMs = performance.now() - t0;

    // The lockdown. Nothing else may run on this instance until every statement succeeded.
    for (const sql of startupStatements(config.startup)) {
      try {
        await step(conn.query(sql));
      } catch (error) {
        throw new EngineError('ENGINE_FAILED', `Engine startup failed at "${sql}": ${firstLine(error)}`, { cause: error });
      }
    }
    const table = await step(conn.query(LOCK_CHECK_SQL));
    const row = table.toArray()[0]?.toJSON() as LockCheckRow | undefined;
    const problems = row ? lockProblems(row, config.startup) : ['lock check returned no row'];
    if (problems.length > 0) {
      throw new EngineError('ENGINE_FAILED', `Engine is not locked down: ${problems.join('; ')}`);
    }
  } catch (error) {
    dispose();
    if (error instanceof EngineError) throw error;
    throw new EngineError('ENGINE_FAILED', `Engine failed to start: ${firstLine(error)}`, { cause: error });
  }

  const totalMs = performance.now() - t0;
  const timings: BootTimings = {
    instantiateMs: Math.round(instantiateMs),
    lockdownMs: Math.round(totalMs - instantiateMs),
    totalMs: Math.round(totalMs),
  };

  return {
    crashed,
    timings,
    dispose,

    run(sql, maxRows) {
      return runStreamedQuery(conn, sql, maxRows);
    },

    async copyOut(statement, path) {
      try {
        await db.registerFileBuffer(path, new Uint8Array(0));
        try {
          const table = await conn.query(statement);
          const rows = copiedRows(table.getChildAt(0)?.get(0));
          const bytes = await db.copyFileToBuffer(path);
          return { bytes, rows };
        } finally {
          await db.dropFile(path).catch(() => undefined);
        }
      } catch (error) {
        throw toEngineError(error);
      }
    },

    async register(file) {
      if (file.bytes) {
        await db.registerFileBuffer(file.path, file.bytes.slice());
      } else if (file.blob) {
        await db.registerFileHandle(file.path, file.blob, DuckDBDataProtocol.BROWSER_FILEREADER, true);
      } else {
        throw new EngineError('INVALID_ARGUMENT', `Nothing to register for ${file.path}`);
      }
    },

    async drop(path) {
      await db.dropFile(path);
    },
  };
};
