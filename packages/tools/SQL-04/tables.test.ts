import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { importFile, releaseTable, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { combinedLimitDiagnostic, heldBytes, importTable, prepareTable, STUDIO_COMBINED_LIMIT, STUDIO_TABLES_LIMITS } from '@dataopskit/tool-dat-03/budget';
import { ensureTables, renameTable, tableNameFromFile, tableNameProblem } from './tables.ts';
import { runQuery } from './logic.ts';
import { SQL04_LIMITS } from './tool.ts';

const enc = new TextEncoder();
const csv = (name: string, text: string) => ({ name, bytes: enc.encode(text) });

let engine: NodeDuckDBEngine;
beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
}, 60_000);
afterAll(async () => {
  await engine.close();
});

describe('table names (#8)', () => {
  it('derives a safe relation name from the file name', () => {
    expect(tableNameFromFile('customers.csv', [])).toBe('customers');
    expect(tableNameFromFile('Orders 2024 (final).PARQUET', [])).toBe('orders_2024_final');
    expect(tableNameFromFile('events.ndjson', [])).toBe('events');
    expect(tableNameFromFile('2024-sales.csv', [])).toBe('t_2024_sales');
    expect(tableNameFromFile('Café.csv', [])).toBe('cafe');
    expect(tableNameFromFile('!!!.csv', [])).toBe('table');
    expect(tableNameFromFile('input.csv', [])).toBe('input_2');
    expect(tableNameFromFile('__dok_rows.csv', [])).toBe('dok_rows');
    expect(tableNameFromFile(`${'a'.repeat(60)}.csv`, [])).toHaveLength(31);
  });

  it('adds a suffix when the name is taken', () => {
    expect(tableNameFromFile('orders.csv', ['orders'])).toBe('orders_2');
    expect(tableNameFromFile('orders.csv', ['orders', 'orders_2'])).toBe('orders_3');
    const long = 'b'.repeat(31);
    const next = tableNameFromFile(`${long}.csv`, [long]);
    expect(next).toHaveLength(31);
    expect(next.endsWith('_2')).toBe(true);
  });

  it('says why a name is refused', () => {
    expect(tableNameProblem('customers', [])).toBeNull();
    expect(tableNameProblem('', [])).toMatch(/Enter a name/);
    expect(tableNameProblem('Customers', [])).toMatch(/lower-case/);
    expect(tableNameProblem('1st', [])).toMatch(/starting with a letter/);
    expect(tableNameProblem('a-b', [])).toMatch(/lower-case/);
    expect(tableNameProblem('x'.repeat(32), [])).toMatch(/31 characters/);
    expect(tableNameProblem('input', [])).toMatch(/main file/);
    expect(tableNameProblem('__dok_x', [])).not.toBeNull();
    expect(tableNameProblem('orders', ['orders'])).toMatch(/already open/);
  });
});

describe('extra tables in the engine (#8)', () => {
  it('JOINs and UNIONs "input" with named tables, through the usual statement check', async () => {
    const input = await importFile(engine, csv('orders.csv', 'id,customer_id,amount\n1,10,5\n2,11,7\n3,10,1\n'));
    if (!input.ok) throw new Error('input did not import');
    const customers = await importTable(engine, 'customers', csv('customers.csv', 'id,name\n10,Ada\n11,Lin\n'), heldBytes(input.table));
    const more = await importTable(engine, 'more_orders', csv('more.csv', 'id,customer_id,amount\n4,11,2\n'), heldBytes(input.table));
    if (!customers.ok || !more.ok) throw new Error('tables did not import');
    const extras = [customers.table, more.table];

    const joined = await runQuery(engine, input.table, 'SELECT c.name, sum(o.amount) AS total FROM "input" o JOIN "customers" c ON c.id = o.customer_id GROUP BY c.name ORDER BY c.name', undefined, extras);
    expect(joined.ok && joined.output.rows.map((r) => r[0])).toEqual(['Ada', 'Lin']);
    expect(joined.ok && joined.output.rows.map((r) => String(r[1]))).toEqual(['6', '7']);

    const unioned = await runQuery(engine, input.table, 'SELECT count(*) AS n FROM (SELECT * FROM "input" UNION ALL SELECT * FROM more_orders)', undefined, extras);
    expect(unioned.ok && String(unioned.output.rows[0]![0])).toBe('4');

    // The statement check still refuses readers and file-like tables beside the named ones.
    const blocked = await runQuery(engine, input.table, `SELECT * FROM "customers", read_csv('/user/f1.csv')`, undefined, extras);
    expect(!blocked.ok && blocked.diagnostics[0]!.code).toBe('STATEMENT_BLOCKED');

    for (const table of [...extras, input.table]) await releaseTable(engine, table);
  });

  it('rebuilds every table after an engine restart drops them, and renames without losing records', async () => {
    const input = await importFile(engine, csv('a.csv', 'k\n1\n2\n'));
    const extra = await importTable(engine, 'lookup', csv('lookup.csv', 'k,v\n1,one\n2,two\n'), 0);
    if (!input.ok || !extra.ok) throw new Error('did not import');
    let lookup: ImportedTable = extra.table;

    lookup = await renameTable(engine, lookup, 'dim');
    expect(lookup.relation).toBe('dim');
    await expect(engine.query('SELECT * FROM "lookup"')).rejects.toThrow();
    const renamed = await engine.query('SELECT v FROM "dim" ORDER BY k', { maxRows: 10 });
    expect(renamed.rows.map((r) => r.v)).toEqual(['one', 'two']);

    // A restart drops tables but keeps the files: ensureTables builds them again.
    await engine.query('DROP VIEW "dim"');
    await engine.query('DROP TABLE "__dok_rows_dim"');
    await engine.query('DROP VIEW "input"');
    await ensureTables(engine, input.table, [lookup]);
    const again = await runQuery(engine, input.table, 'SELECT d.v FROM "input" i JOIN dim d USING (k) ORDER BY k', undefined, [lookup]);
    expect(again.ok && again.output.rows.map((r) => r[0])).toEqual(['one', 'two']);

    // Renaming after a restart (rows gone) still works: the next ensureTables uses the new name.
    await engine.query('DROP VIEW "dim"');
    await engine.query('DROP TABLE "__dok_rows_dim"');
    lookup = await renameTable(engine, lookup, 'dim2');
    await ensureTables(engine, input.table, [lookup]);
    const third = await engine.query('SELECT count(*) AS n FROM dim2', { maxRows: 1 });
    expect(String(third.rows[0]!.n)).toBe('2');

    await releaseTable(engine, lookup);
    await releaseTable(engine, input.table);
  });
});

describe('the combined budget (#8)', () => {
  it('refuses a file that would pass the budget before reading it', async () => {
    const outcome = await prepareTable(csv('big.csv', 'a\n1\n'), STUDIO_COMBINED_LIMIT - 2);
    expect(!outcome.ok && outcome.diagnostics.map((d) => d.code)).toEqual(['FILE_LIMIT']);
    expect(!outcome.ok && outcome.diagnostics[0]!.message).toContain('256 MiB');
    const fits = await prepareTable(csv('small.csv', 'a\n1\n'), 1024);
    expect(fits.ok).toBe(true);
  });

  it('refuses a Parquet file whose data uncompressed leaves no room, from its footer', async () => {
    const parquet = { name: 'orders.parquet', bytes: new Uint8Array(readFileSync(new URL('../DAT-03/fixtures/orders-zstd.parquet', import.meta.url))) };
    const outcome = await importTable(engine, 'orders', parquet, STUDIO_COMBINED_LIMIT - 10);
    expect(!outcome.ok && outcome.diagnostics.map((d) => d.code)).toEqual(['FILE_LIMIT']);
    expect(!outcome.ok && outcome.diagnostics[0]!.message).toMatch(/open files would hold/);
    await expect(engine.query('SELECT * FROM "orders"')).rejects.toThrow();
  });

  it('counts Parquet by its data uncompressed and CSV by its size', async () => {
    const parquet = { name: 'orders.parquet', bytes: new Uint8Array(readFileSync(new URL('../DAT-03/fixtures/orders-zstd.parquet', import.meta.url))) };
    const imported = await importTable(engine, 'pq', parquet, 0);
    if (!imported.ok) throw new Error('did not import');
    expect(heldBytes(imported.table)).toBe(imported.table.dataBytes);
    await releaseTable(engine, imported.table);
    const text = csv('t.csv', 'a\n1\n');
    const csvTable = await importTable(engine, 't', text, 0);
    if (!csvTable.ok) throw new Error('did not import');
    expect(heldBytes(csvTable.table)).toBe(text.bytes.byteLength);
    await releaseTable(engine, csvTable.table);
  });

  it('says what it holds, and the Limits box and spec.md say the same', () => {
    expect(combinedLimitDiagnostic(300 * 1024 * 1024).message).toMatch(/300(\.0)? MiB/);
    expect(combinedLimitDiagnostic(null).message).toContain('more than 256 MiB');
    expect(SQL04_LIMITS).toContain(STUDIO_TABLES_LIMITS);
    const spec = readFileSync(new URL('./spec.md', import.meta.url), 'utf8');
    expect(spec).toContain(STUDIO_TABLES_LIMITS);
  });
});
