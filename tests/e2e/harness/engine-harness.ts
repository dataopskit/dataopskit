/**
 * Test-only page script for tests/e2e/duckdb-engine.spec.ts.
 * Bundled by the spec with esbuild and served only through a Playwright route at
 * /__e2e__/engine-harness.js. It is never part of the site build.
 * Exposes the real DuckDBEngine on window.__dok with JSON-safe results.
 */
import { DuckDBEngine, EngineError, type DuckDBEngineOptions } from '../../../packages/engines/src/index.ts';

type Outcome<T> = { ok: true; value: T; ms: number } | { ok: false; code: string; message: string; ms: number };

async function outcome<T>(fn: () => Promise<T>): Promise<Outcome<T>> {
  const t0 = performance.now();
  try {
    const value = await fn();
    return { ok: true, value, ms: Math.round(performance.now() - t0) };
  } catch (error) {
    const ms = Math.round(performance.now() - t0);
    if (error instanceof EngineError) return { ok: false, code: error.code, message: error.message, ms };
    return { ok: false, code: 'THROWN', message: String(error), ms };
  }
}

function fromBase64(base64: string): Uint8Array {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i);
  return bytes;
}

const engines: DuckDBEngine[] = [];
let engine: DuckDBEngine | null = null;
const controllers = new Map<string, AbortController>();

function current(): DuckDBEngine {
  if (!engine) throw new Error('Call start() first.');
  return engine;
}

const api = {
  start(options: Pick<DuckDBEngineOptions, 'extensionRepositoryPath' | 'timeoutMs'> = {}) {
    engine = new DuckDBEngine(options);
    engines.push(engine);
    return outcome(async () => {
      await current().ready();
      return { timings: current().timings, config: current().config };
    });
  },
  register(name: string, base64: string, asFile = false) {
    const bytes = fromBase64(base64);
    return outcome(() => current().registerFile(name, asFile ? new File([bytes as BlobPart], name) : bytes));
  },
  query(sql: string, opts: { maxRows?: number; timeoutMs?: number; abortId?: string } = {}) {
    let signal: AbortSignal | undefined;
    if (opts.abortId) {
      const controller = new AbortController();
      controllers.set(opts.abortId, controller);
      signal = controller.signal;
    }
    return outcome(() =>
      current().query(sql, {
        ...(opts.maxRows !== undefined ? { maxRows: opts.maxRows } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(signal ? { signal } : {}),
      }),
    );
  },
  abort(abortId: string) {
    controllers.get(abortId)?.abort();
  },
  hasAbort(abortId: string) {
    return controllers.has(abortId);
  },
  status() {
    return { state: current().state, generation: current().generation, files: current().listFiles() };
  },
  async closeAll() {
    await Promise.all(engines.map((e) => e.close()));
  },
};

(window as unknown as { __dok: typeof api }).__dok = api;
