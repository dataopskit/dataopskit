import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from './node-engine.ts';
import { EngineError } from './errors.ts';

const FIXTURES = new URL('../../../tools/DAT-03/fixtures/', import.meta.url);
const fixture = (name: string) => new Uint8Array(readFileSync(new URL(name, FIXTURES)));

let engine: NodeDuckDBEngine;

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
}, 60_000);

afterAll(async () => {
  await engine.close();
});

async function failure(sql: string): Promise<EngineError> {
  try {
    await engine.query(sql);
  } catch (error) {
    if (error instanceof EngineError) return error;
    throw error;
  }
  throw new Error(`Expected "${sql}" to fail`);
}

describe('NodeDuckDBEngine: the browser lockdown, in Node', () => {
  it('starts locked, with only the pinned readers loaded', async () => {
    const { rows } = await engine.query(`SELECT
      current_setting('lock_configuration')::VARCHAR AS locked,
      current_setting('enable_external_access')::VARCHAR AS external,
      (SELECT string_agg(extension_name, ',' ORDER BY extension_name) FROM duckdb_extensions() WHERE loaded) AS loaded`);
    expect(rows[0]).toEqual({ locked: 'true', external: 'false', loaded: 'core_functions,json,parquet' });
    // The extension stand-in exists only while the lockdown runs.
    expect((globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest).toBeUndefined();
  });

  it('refuses reads outside /user/, settings and other extensions', async () => {
    expect((await failure("SELECT * FROM read_csv('/etc/passwd')")).message).toMatch(/Permission Error/);
    expect((await failure("SET memory_limit = '2GB'")).message).toMatch(/locked/i);
    expect((await failure('LOAD httpfs')).code).toBe('QUERY_FAILED');
  });

  it('reads CSV, Parquet and JSON at generated paths, with exact values', async () => {
    const csv = await engine.registerFile('my orders.csv', fixture('mixed.csv'));
    expect(csv).toEqual({ path: expect.stringMatching(/^\/user\/f\d+\.csv$/), name: 'my orders.csv', size: 17 });
    const parquet = await engine.registerFile('orders.parquet', fixture('orders-zstd.parquet'));
    const json = await engine.registerFile('events.json', new Blob([fixture('events.json')]) as File);

    const c = await engine.query(`SELECT * FROM read_csv('${csv.path}', delim = ';', header = true)`);
    expect(c.rows).toEqual([
      { code: '1', qty: '2' },
      { code: 'x', qty: '4' },
    ]);
    const p = await engine.query(`SELECT id, amount, instant FROM read_parquet('${parquet.path}') LIMIT 1`);
    expect(p.rows[0]).toEqual({ id: '9007199254740993', amount: '12.50', instant: '2024-02-29T12:30:00Z' });
    expect(p.columns.map((col) => col.type)).toEqual(['BIGINT', 'DECIMAL(10,2)', 'TIMESTAMP WITH TIME ZONE']);
    const j = await engine.query(`SELECT count(*) AS n FROM read_json('${json.path}', format = 'array')`);
    expect(j.rows).toEqual([{ n: '2' }]);
  });

  it('caps rows and reports truncation', async () => {
    const result = await engine.query('SELECT range AS i FROM range(5)', { maxRows: 3 });
    expect(result.rowCount).toBe(3);
    expect(result.truncated).toBe(true);
    expect((await engine.query('SELECT 1 AS one', { maxRows: 3 })).truncated).toBe(false);
  });

  it('refuses an already-aborted query', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(engine.query('SELECT 1', { signal: controller.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('restart() relocks, keeps files at their paths and drops tables', async () => {
    const file = await engine.registerFile('tab.tsv', fixture('tab.tsv'));
    await engine.query('CREATE TABLE scratch AS SELECT 1 AS x');
    const before = engine.generation;
    await engine.restart();
    expect(engine.generation).toBe(before + 1);
    expect((await engine.query(`SELECT count(*) AS n FROM read_csv('${file.path}', delim = '\t')`)).rows).toEqual([{ n: '1' }]);
    expect((await failure('SELECT * FROM scratch')).message).toMatch(/scratch/);
    expect((await failure("SELECT * FROM read_csv('/etc/hosts')")).message).toMatch(/Permission Error/);
  });
});
