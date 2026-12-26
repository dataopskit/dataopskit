import { afterEach, describe, expect, it, vi } from 'vitest';
import { BOOT_TIMEOUT_MS, DuckDBEngine } from './engine.ts';
import { EngineError, isFatalWorkerError, toEngineError } from './errors.ts';
import type { BootConfig, EngineInstance, FileRecord, InstanceFactory } from './instance.ts';
import { NodeDuckDBEngine } from './node-engine.ts';
import { DUCKDB_WASM_BYTES } from './pins.ts';

// A fake worker boot: records the order of boots, registrations and queries.
// "SLOW" never finishes (a busy worker); "BAD" fails like a DuckDB parser error.
function fakeBoot(options: { failBoots?: number } = {}) {
  const log: string[] = [];
  const instances: Array<EngineInstance & { n: number; disposed: boolean; files: FileRecord[]; crash(e: Error): void }> = [];
  let failures = options.failBoots ?? 0;
  const boot: InstanceFactory = async (config) => {
    if (failures > 0) {
      failures -= 1;
      log.push('boot:failed');
      throw new EngineError('ENGINE_FAILED', 'Engine startup failed at "LOAD json": signature invalid');
    }
    const n = instances.length + 1;
    log.push(`boot#${n}:locked:${config.startup.extensionRepository}`);
    let crash: (e: Error) => void = () => {};
    const crashed = new Promise<never>((_, reject) => {
      crash = reject;
    });
    crashed.catch(() => {});
    const instance = {
      n,
      disposed: false,
      files: [] as FileRecord[],
      crash: (e: Error) => crash(e),
      crashed,
      timings: { instantiateMs: 1, lockdownMs: 1, totalMs: 2 },
      async run(sql: string, maxRows: number) {
        log.push(`run#${n}:${sql}`);
        if (sql === 'SLOW') return new Promise<never>(() => {});
        if (sql === 'BAD') throw new EngineError('QUERY_FAILED', 'Parser Error: syntax error');
        if (sql === 'TRAP') throw new WebAssembly.RuntimeError('memory access out of bounds');
        if (sql === 'TRAP_POSTMESSAGE') {
          // AsyncDuckDB reconstructs worker ERROR replies as plain Error with `name` copied.
          const err = new Error('unreachable');
          err.name = 'RuntimeError';
          throw err;
        }
        if (sql === 'WASM_OOM') throw new RangeError('WebAssembly.Memory.grow(): Unable to grow instance memory');
        if (sql === 'ABORT_OOM') throw new Error('Aborted(OOM)');
        return { columns: [{ name: 'n', type: 'INTEGER' }], rows: [{ n, maxRows }], rowCount: 1, truncated: false };
      },
      async copyOut(statement: string, path: string) {
        log.push(`copy#${n}:${path}`);
        if (statement.includes('SLOW')) return new Promise<never>(() => {});
        return { bytes: new TextEncoder().encode('n\n1\n'), rows: 1 };
      },
      async register(file: FileRecord) {
        log.push(`register#${n}:${file.path}`);
        instance.files.push(file);
      },
      async drop(path: string) {
        log.push(`drop#${n}:${path}`);
      },
      dispose() {
        instance.disposed = true;
        log.push(`dispose#${n}`);
      },
    };
    instances.push(instance);
    return instance;
  };
  return { boot, log, instances };
}

const ORIGIN = 'http://127.0.0.1:4321';

describe('DuckDBEngine startup', () => {
  it('boots once, offers nothing before the lock, and uses same-origin pinned URLs', async () => {
    const { boot, log } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    expect(engine.state).toBe('idle');
    expect(engine.config.workerUrl).toBe(`${ORIGIN}/duckdb/1.32.0/duckdb-browser-eh.worker.js`);
    expect(engine.config.wasmUrl).toBe(`${ORIGIN}/duckdb/1.32.0/duckdb-eh.wasm`);
    expect(engine.config.startup.extensionRepository).toBe(`${ORIGIN}/duckdb/ext`);

    const first = engine.ready();
    expect(engine.state).toBe('starting');
    await Promise.all([first, engine.ready(), engine.query('SELECT 1')]);
    expect(engine.state).toBe('ready');
    expect(engine.generation).toBe(1);
    expect(log).toEqual([`boot#1:locked:${ORIGIN}/duckdb/ext`, 'run#1:SELECT 1']);
  });

  it('hands the progress callback to the first successful start only, with the pinned WASM size (#188)', async () => {
    const configs: BootConfig[] = [];
    const { boot } = fakeBoot({ failBoots: 1 });
    const recording: InstanceFactory = (config) => {
      configs.push(config);
      return boot(config);
    };
    const onProgress = () => {};
    const engine = new DuckDBEngine({ origin: ORIGIN, boot: recording, onProgress });
    expect(configs).toEqual([]); // Creating an engine starts nothing.
    await expect(engine.ready()).rejects.toThrow();
    await engine.ready(); // A retry after a failed start still reports.
    await expect(engine.query('SLOW', { timeoutMs: 20 })).rejects.toMatchObject({ code: 'TIMEOUT' });
    await engine.ready(); // The restart after a time limit doesn't.
    expect(configs).toHaveLength(3);
    expect(configs.map((c) => c.onProgress)).toEqual([onProgress, onProgress, undefined]);
    for (const config of configs) expect(config.wasmBytes).toBe(DUCKDB_WASM_BYTES);
  });

  it('reports a failed boot and retries on the next call', async () => {
    const { boot, log } = fakeBoot({ failBoots: 1 });
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    await expect(engine.ready()).rejects.toMatchObject({ code: 'ENGINE_FAILED', message: /signature invalid/ });
    expect(engine.state).toBe('failed');
    await engine.ready();
    expect(engine.state).toBe('ready');
    expect(log).toEqual(['boot:failed', `boot#1:locked:${ORIGIN}/duckdb/ext`]);
  });

  it('needs an origin and validates its limits', () => {
    expect(() => new DuckDBEngine({ boot: fakeBoot().boot })).toThrow(/origin/);
    expect(() => new DuckDBEngine({ origin: ORIGIN, memoryLimit: 'lots' })).toThrow(/memory limit/);
    expect(() => new DuckDBEngine({ origin: ORIGIN, timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => new DuckDBEngine({ origin: ORIGIN, extensionRepositoryPath: 'https://evil.test/ext' })).toThrow();
  });
});

describe('DuckDBEngine files', () => {
  it('registers files under generated /user/ paths and keeps its own copy of bytes', async () => {
    const { boot, instances } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    const bytes = new TextEncoder().encode('id\n1\n');
    const a = await engine.registerFile("orders'; DROP.csv", bytes);
    const b = await engine.registerFile('events.ndjson', new File(['{"id":1}\n'], 'events.ndjson'));
    expect(a).toEqual({ path: '/user/f1.csv', name: "orders'; DROP.csv", size: 5 });
    expect(b).toEqual({ path: '/user/f2.ndjson', name: 'events.ndjson', size: 9 });
    bytes[0] = 0x21;
    expect(instances[0]!.files[0]!.bytes?.[0]).toBe(0x69);
    expect(instances[0]!.files[1]!.blob).toBeInstanceOf(Blob);
    expect(engine.listFiles().map((f) => f.path)).toEqual(['/user/f1.csv', '/user/f2.ndjson']);
  });

  it('refuses anything but a File, Blob or Uint8Array (no writable handles)', async () => {
    const { boot } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    const handle = { kind: 'file', name: 'x.csv', createWritable() {} } as unknown as File;
    await expect(engine.registerFile('x.csv', handle)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('forgets removed files, so a restart does not bring them back', async () => {
    const { boot, log } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    const { path } = await engine.registerFile('a.csv', new Uint8Array([1]));
    await engine.removeFile(path);
    const controller = new AbortController();
    const slow = engine.query('SLOW', { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    await expect(slow).rejects.toMatchObject({ code: 'CANCELLED' });
    await engine.ready();
    expect(engine.generation).toBe(2);
    expect(log.filter((l) => l.startsWith('register#2'))).toEqual([]);
    expect(log).toContain('drop#1:/user/f1.csv');
  });
});

describe('DuckDBEngine cancel and time limit (enforced from outside the worker)', () => {
  it('cancel terminates the busy worker, relocks a new one, then re-registers files', async () => {
    const { boot, log, instances } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    await engine.registerFile('a.csv', new Uint8Array([1, 2]));
    const controller = new AbortController();
    const slow = engine.query('SLOW', { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    await expect(slow).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(instances[0]!.disposed).toBe(true);

    const after = await engine.query('SELECT 42');
    expect(after.rows).toEqual([{ n: 2, maxRows: 10_000 }]);
    expect(engine.generation).toBe(2);
    expect(log).toEqual([
      `boot#1:locked:${ORIGIN}/duckdb/ext`,
      'register#1:/user/f1.csv',
      'run#1:SLOW',
      'dispose#1',
      `boot#2:locked:${ORIGIN}/duckdb/ext`,
      'register#2:/user/f1.csv',
      'run#2:SELECT 42',
    ]);
    expect(instances[1]!.files[0]!.bytes).toEqual(new Uint8Array([1, 2]));
  });

  it('cancel() stops the running query', async () => {
    const { boot, instances } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    const slow = engine.query('SLOW');
    await new Promise((r) => setTimeout(r, 5));
    engine.cancel();
    await expect(slow).rejects.toBeInstanceOf(EngineError);
    await expect(slow).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(instances[0]!.disposed).toBe(true);
    await expect(engine.query('SELECT 1')).resolves.toMatchObject({ rowCount: 1 });
  });

  it('the time limit stops a query and the next one runs on a fresh worker', async () => {
    const { boot, instances } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    await expect(engine.query('SLOW', { timeoutMs: 20 })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(instances[0]!.disposed).toBe(true);
    const next = await engine.query('SELECT 1', { maxRows: 5 });
    expect(next.rows).toEqual([{ n: 2, maxRows: 5 }]);
  });

  it('a worker crash fails the query and restarts', async () => {
    const { boot, instances } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    const slow = engine.query('SLOW');
    await new Promise((r) => setTimeout(r, 5));
    instances[0]!.crash(new EngineError('ENGINE_FAILED', 'DuckDB worker stopped: out of memory'));
    await expect(slow).rejects.toMatchObject({ code: 'ENGINE_FAILED' });
    await expect(engine.query('SELECT 1')).resolves.toMatchObject({ rows: [{ n: 2 }] });
  });

  it('a SQL error does not restart the engine', async () => {
    const { boot } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    await expect(engine.query('BAD')).rejects.toMatchObject({ code: 'QUERY_FAILED', message: /syntax error/ });
    await engine.query('SELECT 1');
    expect(engine.generation).toBe(1);
  });

  it('a WebAssembly trap or WASM OOM discards the broken worker and restarts', async () => {
    for (const sql of ['TRAP', 'TRAP_POSTMESSAGE', 'WASM_OOM', 'ABORT_OOM'] as const) {
      const { boot, instances } = fakeBoot();
      const engine = new DuckDBEngine({ origin: ORIGIN, boot });
      await expect(engine.query(sql)).rejects.toMatchObject({ code: 'ENGINE_FAILED' });
      expect(instances[0]!.disposed).toBe(true);
      const next = await engine.query('SELECT 1');
      expect(next.rows).toEqual([{ n: 2, maxRows: 10_000 }]);
      expect(engine.generation).toBe(2);
    }
    expect(isFatalWorkerError(new Error('Out of Memory Error: failed to allocate data of size 8.0 MiB'))).toBe(false);
    expect(isFatalWorkerError(new Error('Parser Error: syntax error'))).toBe(false);
    expect(isFatalWorkerError(new Error('Binder Error: Referenced column "unreachable" not found in FROM clause!'))).toBe(false);
    expect(isFatalWorkerError(new Error('Invalid Input Error: the value is unreachable'))).toBe(false);
    expect(isFatalWorkerError(new Error('Invalid Input Error: Aborted(OOM)'))).toBe(false);
    expect(isFatalWorkerError(new Error('std::bad_alloc'))).toBe(true);
    expect(isFatalWorkerError(new Error('Aborted(OOM)'))).toBe(true);
    expect(isFatalWorkerError(new WebAssembly.RuntimeError('unreachable'))).toBe(true);
  });

  it('never classifies DuckDB SQL errors mentioning "unreachable" as fatal worker crashes', async () => {
    const node = new NodeDuckDBEngine();
    try {
      for (const sql of ['SELECT unreachable', "SELECT error('the value is unreachable')"]) {
        const err = await node.query(sql).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(EngineError);
        const engineErr = err as EngineError;
        expect(engineErr.code).toBe('QUERY_FAILED');
        expect(isFatalWorkerError(engineErr.cause)).toBe(false);
        expect(toEngineError(engineErr.cause).code).toBe('QUERY_FAILED');
      }
    } finally {
      await node.close();
    }
  }, 60_000);

  it('runs operations in order and skips a queued query that was cancelled', async () => {
    const { boot, log } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    const controller = new AbortController();
    const first = engine.query('SELECT 1');
    const second = engine.query('SELECT 2', { signal: controller.signal });
    const third = engine.query('SELECT 3');
    controller.abort();
    await expect(first).resolves.toBeDefined();
    await expect(second).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(third).resolves.toBeDefined();
    expect(log.filter((l) => l.startsWith('run'))).toEqual(['run#1:SELECT 1', 'run#1:SELECT 3']);
  });

  it('cancels a query whose signal aborts while the engine is still starting', async () => {
    const { boot, log } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    const controller = new AbortController();
    const slow = engine.query('SLOW', { signal: controller.signal });
    queueMicrotask(() => controller.abort());
    await expect(slow).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(log.some((l) => l.startsWith('run#'))).toBe(false);
  });

  it('validates query arguments without touching the worker', async () => {
    const { boot, log } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    await expect(engine.query('  ')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(engine.query('SELECT 1', { maxRows: -1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(engine.query('SELECT 1', { timeoutMs: 1.5 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(log).toEqual([]);
  });

  it('close() stops the worker and refuses further work', async () => {
    const { boot, instances } = fakeBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    await engine.ready();
    await engine.close();
    expect(instances[0]!.disposed).toBe(true);
    expect(engine.state).toBe('closed');
    await expect(engine.query('SELECT 1')).rejects.toMatchObject({ code: 'ENGINE_CLOSED' });
    await expect(engine.registerFile('a.csv', new Uint8Array([1]))).rejects.toMatchObject({ code: 'ENGINE_CLOSED' });
  });
});

describe('DuckDBEngine boot cleanup (#5)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A boot that waits until the test lets it finish, and records whether it was told to stop. */
  function heldBoot() {
    const held = fakeBoot();
    const signals: AbortSignal[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const boot: InstanceFactory = async (config) => {
      signals.push(config.signal!);
      await gate;
      return held.boot(config);
    };
    return { ...held, boot, signals, release };
  }

  it('a boot that times out is told to stop, and disposed if it finishes later', async () => {
    vi.useFakeTimers();
    const { boot, signals, release, instances } = heldBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    const ready = engine.ready();
    ready.catch(() => undefined);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(BOOT_TIMEOUT_MS);
    await expect(ready).rejects.toMatchObject({ code: 'ENGINE_FAILED', message: 'Engine did not start in time.' });
    expect(signals[0]!.aborted).toBe(true);
    expect(engine.state).toBe('failed');

    // The worker finishes starting after all: it is thrown away, not left running.
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(instances).toHaveLength(1);
    expect(instances[0]!.disposed).toBe(true);
  });

  it('close() during a boot stops it and disposes what it made', async () => {
    const { boot, signals, release, instances } = heldBoot();
    const engine = new DuckDBEngine({ origin: ORIGIN, boot });
    const ready = engine.ready();
    ready.catch(() => undefined);
    await engine.close();
    expect(signals[0]!.aborted).toBe(true);
    release();
    await expect(ready).rejects.toMatchObject({ code: 'ENGINE_CLOSED' });
    await vi.waitFor(() => expect(instances[0]?.disposed).toBe(true));
    expect(engine.state).toBe('closed');
  });

  it('a boot that starts in time keeps its worker and gets a fresh, unaborted signal', async () => {
    const { boot, instances } = fakeBoot();
    const seen: AbortSignal[] = [];
    const engine = new DuckDBEngine({ origin: ORIGIN, boot: (config) => (seen.push(config.signal!), boot(config)) });
    await engine.ready();
    expect(seen[0]!.aborted).toBe(false);
    expect(instances[0]!.disposed).toBe(false);
    await engine.close();
    expect(instances[0]!.disposed).toBe(true);
  });
});
