/**
 * NodeDuckDBEngine: the same pinned DuckDB, readers and lockdown as the browser engine, run in
 * Node for Vitest. Tools test their real SQL against it.
 *
 * - Same package and wasm (`@duckdb/duckdb-wasm` 1.32.0, `eh`), loaded through its Node build.
 * - Same startup statements (lockdown.ts), read back with the same lock check.
 * - Same signed `parquet` and `json` extensions: their pinned, SHA-256-verified bytes are served
 *   to DuckDB's extension download by an in-memory stand-in for XMLHttpRequest, which exists
 *   only while the lockdown runs and answers nothing but the pinned extension URLs.
 * - Same Arrow conversion (arrow.ts), so exact values match the browser byte for byte.
 *
 * Test only: it reads node:fs and never ships. The Node build is blocking, so a running query
 * cannot be cancelled or timed out; `signal` is checked before a query starts. Browser cancel
 * and time limits are covered by the Playwright tests.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tableFromIPC } from 'apache-arrow';
import type { QueryEngine, QueryOptions, QueryResult, RegisteredFile } from '@dataopskit/core';
import { readPins, vendorExtension, extensionServedPath } from '../../scripts/duckdb-assets.mjs';
import { batchRows, schemaColumns, schemaNeedsDescribe } from './arrow.ts';
import { EngineError, firstLine } from './errors.ts';
import {
  EXPORT_FORMATS,
  assertFiniteJson,
  copiedRows,
  copyOptions,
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
import { DEFAULT_MEMORY_LIMIT, LOCK_CHECK_SQL, lockProblems, startupStatements, type LockCheckRow, type StartupConfig } from './lockdown.ts';
import { DUCKDB_EXTENSIONS } from './pins.ts';

/** A made-up origin: the stand-in answers it from memory, so nothing goes on the network. */
export const NODE_EXTENSION_ORIGIN = 'http://duckdb-extensions.invalid';

const require = createRequire(import.meta.url);

interface BlockingConnection {
  useUnsafe<R>(callback: (bindings: { runQuery(conn: number, sql: string): Uint8Array }, conn: number) => R): R;
  close(): void;
}

interface BlockingDuckDB {
  instantiate(): Promise<unknown>;
  open(config: Record<string, unknown>): void;
  connect(): BlockingConnection;
  registerFileBuffer(name: string, buffer: Uint8Array): void;
  copyFileToBuffer(name: string): Uint8Array;
  dropFile(name: string): void;
  reset(): void;
}

interface DuckDBNodeModule {
  createDuckDB(bundles: Record<string, { mainModule: string; mainWorker: string }>, logger: unknown, runtime: unknown): Promise<BlockingDuckDB>;
  VoidLogger: new () => unknown;
  NODE_RUNTIME: unknown;
}

/** A synchronous XMLHttpRequest that serves only the given URL → bytes map. */
function pinnedXhr(served: ReadonlyMap<string, Uint8Array>) {
  return class PinnedExtensionRequest {
    status = 0;
    response: ArrayBuffer | null = null;
    responseType = '';
    private url = '';
    private bytes: Uint8Array | undefined;

    open(method: string, url: string): void {
      this.url = method === 'GET' || method === 'HEAD' ? url : '';
    }

    setRequestHeader(): void {}

    send(): void {
      this.bytes = served.get(this.url);
      this.status = this.bytes ? 200 : 404;
      const bytes = this.bytes ?? new Uint8Array(0);
      this.response = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    }

    getResponseHeader(name: string): string | null {
      return this.bytes && name.toLowerCase() === 'content-length' ? String(this.bytes.byteLength) : null;
    }

    getAllResponseHeaders(): string {
      return this.bytes ? `content-length: ${this.bytes.byteLength}\r\n` : '';
    }
  };
}

interface FileRecord {
  path: string;
  name: string;
  size: number;
  bytes: Uint8Array;
}

export interface NodeDuckDBEngineOptions {
  memoryLimit?: string;
  maxRows?: number;
}

export class NodeDuckDBEngine implements QueryEngine {
  private db: BlockingDuckDB | null = null;
  private conn: BlockingConnection | null = null;
  private readonly files = new Map<string, FileRecord>();
  private sequence = 0;
  private exportSequence = 0;
  private bootCount = 0;
  private readonly startup: StartupConfig;
  private readonly defaultMaxRows: number;
  private extensions: Map<string, Uint8Array> | null = null;

  constructor(options: NodeDuckDBEngineOptions = {}) {
    const pins = readPins();
    this.startup = {
      extensionRepository: `${NODE_EXTENSION_ORIGIN}${pins.extensions.repositoryPath}`,
      extensions: DUCKDB_EXTENSIONS,
      memoryLimit: options.memoryLimit ?? DEFAULT_MEMORY_LIMIT,
    };
    this.defaultMaxRows = options.maxRows ?? 10_000;
  }

  /** How many times DuckDB has been started (1 after ready(), +1 per restart()). */
  get generation(): number {
    return this.bootCount;
  }

  /** Starts and locks DuckDB. Every other method calls it first. */
  async ready(): Promise<void> {
    if (this.conn) return;
    await this.boot();
  }

  /**
   * Throws the database away and starts a new locked one, then registers the files again at the
   * same paths: what the browser engine does after a cancel or time limit. Tables and views are gone.
   */
  async restart(): Promise<void> {
    this.dispose();
    await this.boot();
  }

  async registerFile(name: string, data: File | Uint8Array): Promise<RegisteredFile> {
    await this.ready();
    let bytes: Uint8Array;
    if (data instanceof Uint8Array) bytes = data.slice();
    else if (typeof Blob !== 'undefined' && data instanceof Blob) bytes = new Uint8Array(await data.arrayBuffer());
    else throw new EngineError('INVALID_ARGUMENT', 'Only a File, Blob or Uint8Array can be registered.');
    this.sequence += 1;
    const record: FileRecord = { path: userFilePath(this.sequence, name), name, size: bytes.byteLength, bytes };
    this.files.set(record.path, record);
    this.db!.registerFileBuffer(record.path, record.bytes.slice());
    return { path: record.path, name: record.name, size: record.size };
  }

  async removeFile(path: string): Promise<void> {
    if (!this.files.delete(path)) return;
    this.db?.dropFile(path);
  }

  listFiles(): RegisteredFile[] {
    return [...this.files.values()].map(({ path, name, size }) => ({ path, name, size }));
  }

  async query(sql: string, opts: QueryOptions = {}): Promise<QueryResult> {
    if (typeof sql !== 'string' || sql.trim() === '') {
      throw new EngineError('INVALID_ARGUMENT', 'SQL must be a non-empty string.');
    }
    if (opts.signal?.aborted) throw new EngineError('CANCELLED', 'Query cancelled.');
    await this.ready();
    const maxRows = opts.maxRows ?? this.defaultMaxRows;
    let ipc: Uint8Array;
    try {
      ipc = this.conn!.useUnsafe((bindings, id) => bindings.runQuery(id, sql));
    } catch (error) {
      throw new EngineError('QUERY_FAILED', firstLine(error), { cause: error });
    }
    const table = tableFromIPC(ipc);
    let describedTypes: string[] | undefined;
    if (schemaNeedsDescribe(table.schema)) {
      try {
        const desc = tableFromIPC(
          this.conn!.useUnsafe((bindings, id) => bindings.runQuery(id, `DESCRIBE ${sql.trim().replace(/;+\s*$/, '')}`)),
        );
        const types = desc.toArray().map((r) => String((r.toJSON() as { column_type?: unknown }).column_type ?? ''));
        if (types.length === table.schema.fields.length) describedTypes = types;
      } catch {
        // Non-describable statement: fall back to Arrow schema metadata alone.
      }
    }
    const columns = schemaColumns(table.schema, describedTypes);
    const rows: Record<string, unknown>[] = [];
    for (const batch of table.batches) {
      const room = maxRows - rows.length;
      if (room <= 0) break;
      rows.push(...batchRows(batch, columns, room, describedTypes));
    }
    return { columns, rows, rowCount: rows.length, truncated: table.numRows > rows.length };
  }

  /** The browser engine's exportQuery, in Node: COPY into an in-memory buffer under /user/, then read it back. */
  async exportQuery(select: string, format: ExportFormat, opts: ExportQueryOptions = {}): Promise<ExportedFile> {
    if (!EXPORT_FORMATS.includes(format)) throw new EngineError('INVALID_ARGUMENT', `Unknown export format: ${String(format)}`);
    if (typeof select !== 'string' || select.trim() === '') throw new EngineError('INVALID_ARGUMENT', 'The export needs a SELECT.');
    try {
      copyOptions(format, opts.file);
    } catch (error) {
      throw new EngineError('INVALID_ARGUMENT', firstLine(error), { cause: error });
    }
    if (opts.signal?.aborted) throw new EngineError('CANCELLED', 'Query cancelled.');
    await this.ready();
    this.exportSequence += 1;
    const path = exportPath(this.exportSequence, format);
    let written = select;
    if (format === 'parquet' || format === 'csv') {
      const described = await this.query(describeStatement(select), { maxRows: 100_000 });
      const columns = described.rows.map((r) => ({ name: String(r.column_name), type: String(r.column_type) }));
      try {
        written = format === 'parquet' ? parquetSelect(select, columns) : csvSelect(select, columns);
      } catch (error) {
        throw new EngineError('INVALID_ARGUMENT', firstLine(error), { cause: error });
      }
    }
    const statement = copyStatement(written, path, format, opts.file);
    const db = this.db!;
    db.registerFileBuffer(path, new Uint8Array(0));
    let bytes: Uint8Array;
    let rows: number;
    try {
      const table = tableFromIPC(this.conn!.useUnsafe((bindings, id) => bindings.runQuery(id, statement)));
      rows = copiedRows(table.getChildAt(0)?.get(0));
      bytes = db.copyFileToBuffer(path);
    } catch (error) {
      throw new EngineError('QUERY_FAILED', firstLine(error), { cause: error });
    } finally {
      try {
        db.dropFile(path);
      } catch {
        // Already gone.
      }
    }
    try {
      assertFiniteJson(format, bytes);
    } catch (error) {
      throw new EngineError('INVALID_ARGUMENT', firstLine(error), { cause: error });
    }
    const { mime, extension } = exportSpec(format);
    return { format, bytes, rows, mime, extension };
  }

  async close(): Promise<void> {
    this.dispose();
    this.files.clear();
  }

  // -------------------------------------------------------------------------

  private async pinnedExtensions(): Promise<Map<string, Uint8Array>> {
    if (!this.extensions) {
      const pins = readPins();
      const served = new Map<string, Uint8Array>();
      for (const ext of pins.extensions.pinned) {
        // Verified against its SHA-256 pin; downloaded into vendor/ only if it is not there yet.
        const bytes = await vendorExtension({ pins, ext });
        served.set(`${NODE_EXTENSION_ORIGIN}${extensionServedPath(pins, ext.name)}`, bytes);
      }
      this.extensions = served;
    }
    return this.extensions;
  }

  private async boot(): Promise<void> {
    const served = await this.pinnedExtensions();
    const duckdb = require('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs') as DuckDBNodeModule;
    const dist = dirname(require.resolve('@duckdb/duckdb-wasm/dist/duckdb-eh.wasm'));
    const db = await duckdb.createDuckDB(
      {
        mvp: { mainModule: join(dist, 'duckdb-mvp.wasm'), mainWorker: '' },
        eh: { mainModule: join(dist, 'duckdb-eh.wasm'), mainWorker: '' },
      },
      new duckdb.VoidLogger(),
      duckdb.NODE_RUNTIME,
    );
    await db.instantiate();
    db.open({
      path: ':memory:',
      allowUnsignedExtensions: false,
      arrowLosslessConversion: true,
      query: { castBigIntToDouble: false, castDecimalToDouble: false, castTimestampToDate: false },
    });
    const conn = db.connect();
    const run = (sql: string) => tableFromIPC(conn.useUnsafe((bindings, id) => bindings.runQuery(id, sql)));

    const g = globalThis as { XMLHttpRequest?: unknown };
    const previous = g.XMLHttpRequest;
    g.XMLHttpRequest = pinnedXhr(served);
    try {
      for (const sql of startupStatements(this.startup)) {
        try {
          run(sql);
        } catch (error) {
          throw new EngineError('ENGINE_FAILED', `Engine startup failed at "${sql}": ${firstLine(error)}`, { cause: error });
        }
      }
    } finally {
      if (previous === undefined) delete g.XMLHttpRequest;
      else g.XMLHttpRequest = previous;
    }
    const row = run(LOCK_CHECK_SQL).toArray()[0]?.toJSON() as LockCheckRow | undefined;
    const problems = row ? lockProblems(row, this.startup) : ['lock check returned no row'];
    if (problems.length > 0) throw new EngineError('ENGINE_FAILED', `Engine is not locked down: ${problems.join('; ')}`);

    for (const record of this.files.values()) db.registerFileBuffer(record.path, record.bytes.slice());
    this.db = db;
    this.conn = conn;
    this.bootCount += 1;
  }

  private dispose(): void {
    try {
      this.conn?.close();
    } catch {
      // Already closed.
    }
    this.conn = null;
    this.db = null;
  }
}
