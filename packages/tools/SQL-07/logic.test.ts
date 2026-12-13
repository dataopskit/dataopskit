import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { encodeToolHash, executeTool } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { scalar, struct, list, type TypeNode } from '@dataopskit/tool-dat-03/types';
import { diagnosticShape, fixtureBytes, fixtureNames, oracle } from '../DAT-03/test-support.ts';
import { sql07Tool } from './tool.ts';
import {
  ddlEditsKept,
  defaultTableName,
  freshDdlDraft,
  generateDdl,
  nextDdlDraft,
  tableNameFor,
  TARGETS,
  type DdlNaming,
  type Target,
} from './logic.ts';

const EXPECTED = new URL('./expected/', import.meta.url);
const enc = new TextEncoder();
let engine: NodeDuckDBEngine;

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
}, 60_000);

afterAll(async () => {
  await engine.close();
});

const ddl = (name: string, bytes: Uint8Array, target: Target) => executeTool(sql07Tool, { name, bytes }, { delimiter: 'auto', target }, { engine });
const codes = (r: { diagnostics: readonly { code: string }[] }) => r.diagnostics.map((d) => d.code);
const sqlOf = (r: Awaited<ReturnType<typeof ddl>>) => (r.ok ? r.output.sql : null);

/** A pure call with no measured facts beyond the defaults. */
function pure(columns: Array<[string, TypeNode, boolean?]>, target: Target, facts: Array<Record<string, unknown>> = [], naming?: DdlNaming) {
  return generateDdl(
    { columns: columns.map(([name, type, required = false]) => ({ name, type, required })), diagnostics: [] },
    target,
    { columns: columns.map((_, i) => facts[i] ?? {}) },
    naming,
  );
}

describe('SQL-07 oracles (packages/tools/SQL-07/expected)', () => {
  for (const fixture of fixtureNames()) {
    it(fixture, async () => {
      const actual: Record<string, unknown> = {};
      for (const target of TARGETS) {
        const result = await ddl(fixture, fixtureBytes(fixture), target);
        actual[target] = { sql: sqlOf(result), ...diagnosticShape(result.diagnostics) };
      }
      expect(actual).toEqual(oracle(EXPECTED, fixture));
    });
  }

  it('covers every expected file', () => {
    expect(fixtureNames().length).toBe(12);
  });
});

describe('SQL-07 identifiers', () => {
  it('doubles embedded delimiters in quoted names', () => {
    expect(pure([['a"b', scalar('BIGINT')]], 'postgres').sql).toContain('"a""b" BIGINT');
    expect(pure([['a`b', scalar('BIGINT')]], 'delta').sql).toContain('`a``b` BIGINT');
    expect(pure([['a`b', scalar('BIGINT')]], 'snowflake').sql).toContain('"a`b" NUMBER(19,0)');
  });

  it('refuses names PostgreSQL would truncate, counting UTF-8 bytes', () => {
    const fits = 'é'.repeat(31) + 'x'; // 63 bytes
    const long = 'é'.repeat(32); // 64 bytes, 32 characters
    expect(pure([[fits, scalar('BIGINT')]], 'postgres').sql).not.toBeNull();
    const refused = pure([[long, scalar('BIGINT')]], 'postgres');
    expect(refused.sql).toBeNull();
    expect(codes(refused)).toEqual(['IDENTIFIER_UNSUPPORTED']);
    expect(pure([[long, scalar('BIGINT')]], 'snowflake').sql).not.toBeNull();
  });

  it("applies Delta's default column naming restrictions, nested fields included", async () => {
    const spaced = pure([['first name', scalar('VARCHAR')]], 'delta');
    expect(codes(spaced)).toEqual(['IDENTIFIER_UNSUPPORTED']);
    expect(pure([['first name', scalar('VARCHAR')]], 'postgres').sql).toContain('"first name" TEXT');
    const json = await ddl('n.json', enc.encode('[{"m":{"a b":1}}]'), 'delta');
    expect(json.ok).toBe(false);
    expect(json.diagnostics.at(-1)?.message).toContain('The field "a b" in "m"');
    expect(sqlOf(await ddl('n.json', enc.encode('[{"m":{"a b":1}}]'), 'postgres'))).toContain('"m" JSONB');
  });

  it('suppresses only the affected target and names every problem column', () => {
    const result = pure(
      [
        ['ok', scalar('BIGINT')],
        ['bad\u0000one', scalar('BIGINT')],
        ['x', scalar('INTERVAL')],
      ],
      'snowflake',
    );
    expect(result.sql).toBeNull();
    expect(codes(result)).toEqual(['IDENTIFIER_UNSUPPORTED', 'TYPE_UNSUPPORTED']);
    expect(result.diagnostics[1]?.message).toContain('"x" has type INTERVAL');
  });

  it('defaults to a safe table name derived from the source file', async () => {
    expect(defaultTableName('orders.csv')).toBe('orders');
    expect(defaultTableName('2026 monthly.sales.csv')).toBe('_2026_monthly_sales');
    expect(defaultTableName('.csv')).toBe('input');
    expect(defaultTableName('a'.repeat(70) + '.csv')).toHaveLength(63);
    expect(sqlOf(await ddl('orders.csv', enc.encode('id\n1\n'), 'snowflake'))).toMatch(/^CREATE TABLE orders /);
  });

  it('keeps a typed table name for the file name it was typed for, even a blank one, and not for another (#147)', () => {
    const custom = { fileName: 'orders.csv', name: 'my_table' };
    expect(tableNameFor('orders.csv')).toBe('orders');
    // A new delimiter or column type imports the same file again under the same name: it stays.
    expect(tableNameFor('orders.csv', custom)).toBe('my_table');
    expect(tableNameFor('orders.csv', { fileName: 'orders.csv', name: '' })).toBe('');
    // Another file starts from its own default, by the one naming rule.
    expect(tableNameFor('customers.csv', custom)).toBe('customers');
    for (const file of ['2026 monthly.sales.csv', '.csv', 'exports/orders.parquet']) expect(tableNameFor(file, custom)).toBe(defaultTableName(file));
  });

  it('keeps an explicit table name in private input when using the tool contract', async () => {
    const input = { name: 'private-source.csv', bytes: enc.encode('id\n1\n'), tableName: 'private-target' };
    const options = { delimiter: 'auto', target: 'snowflake', unquotedIdentifiers: false } as const;
    const result = await executeTool(sql07Tool, input, options, { engine });
    expect(sqlOf(result)).toMatch(/^CREATE TABLE "private-target" /);
    expect(encodeToolHash(sql07Tool, { input, options }, { includeInput: true }).ok).toBe(false);
  });

  it('treats an edited table name as one identifier and validates it per dialect', () => {
    const fields: Array<[string, TypeNode]> = [['id', scalar('BIGINT')]];
    expect(pure(fields, 'snowflake', [], { tableName: 'sales.orders' }).sql).toContain('CREATE TABLE "sales.orders"');
    expect(pure(fields, 'postgres', [], { tableName: 'sales"orders' }).sql).toContain('CREATE TABLE "sales""orders"');
    expect(codes(pure(fields, 'delta', [], { tableName: 'sales.orders' }))).toEqual(['IDENTIFIER_UNSUPPORTED']);
    expect(codes(pure(fields, 'postgres', [], { tableName: 'é'.repeat(32) }))).toEqual(['IDENTIFIER_UNSUPPORTED']);
    expect(codes(pure(fields, 'snowflake', [], { tableName: '' }))).toEqual(['IDENTIFIER_UNSUPPORTED']);
  });

  it('quotes reserved words, Unicode, symbols and case-sensitive names where needed', () => {
    const fields = ['order_id', 'select', 'étiquette', 'OrderId', 'price$usd', 'first name'].map(
      (name): [string, TypeNode] => [name, scalar('BIGINT')],
    );
    const snowflake = pure(fields, 'snowflake');
    expect(snowflake.sql).toContain('order_id NUMBER(19,0)');
    expect(snowflake.sql).toContain('price$usd NUMBER(19,0)');
    expect(snowflake.sql).toContain('"select" NUMBER(19,0)');
    expect(snowflake.sql).toContain('"étiquette" NUMBER(19,0)');
    expect(snowflake.sql).toContain('"OrderId" NUMBER(19,0)');
    expect(snowflake.sql).toContain('"first name" NUMBER(19,0)');
    expect(snowflake.diagnostics[0]?.message).toContain('"select", "étiquette", "OrderId", "first name"');
    expect(pure(fields, 'snowflake', [], { unquotedIdentifiers: false }).sql).toContain('"order_id" NUMBER(19,0)');
    expect(pure([['OrderId', scalar('BIGINT')]], 'teradata').sql).toContain('OrderId BIGINT');
    expect(pure([['qualify', scalar('BIGINT')]], 'teradata').sql).toContain('"qualify" BIGINT');
    expect(pure([['order_id', scalar('BIGINT')]], 'postgres', [], { unquotedIdentifiers: true }).sql).toContain('order_id BIGINT');
    expect(pure([['select', scalar('BIGINT')]], 'delta', [], { unquotedIdentifiers: true }).sql).toContain('`select` BIGINT');
  });

  it.each([
    'ARRAY_MAX_CARDINALITY',
    'CURRENT_DEFAULT_TRANSFORM_GROUP',
    'CURRENT_TRANSFORM_GROUP_FOR_TYPE',
  ])('quotes the Teradata reserved word %s', (name) => {
    const result = pure([[name, scalar('BIGINT')]], 'teradata');
    expect(result.sql).toContain(`"${name}" BIGINT`);
  });

  it('flags Snowflake column names that can fail even in quotes', () => {
    const result = pure([['CURRENT_DATE', scalar('DATE')]], 'snowflake');
    expect(result.sql).toContain('"CURRENT_DATE" DATE');
    expect(codes(result)).toEqual(['REVIEW_COLUMN_NAMES']);
  });

  it('preserves distinct Snowflake case variants and refuses them on case-insensitive targets', () => {
    const fields: Array<[string, TypeNode]> = [['id', scalar('BIGINT')], ['ID', scalar('BIGINT')]];
    const snowflake = pure(fields, 'snowflake');
    expect(snowflake.sql).toContain('"id" NUMBER(19,0),\n  "ID" NUMBER(19,0)');
    expect(codes(snowflake)).toEqual(['QUOTED_CASE']);
    for (const target of ['teradata', 'delta'] as const) {
      expect(pure(fields, target).sql).toBeNull();
      expect(codes(pure(fields, target))).toEqual(['IDENTIFIER_COLLISION', 'IDENTIFIER_COLLISION']);
    }
  });
});

describe('SQL-07 types', () => {
  it('emits NOT NULL only for required fields', () => {
    const result = pure([['id', scalar('BIGINT'), true], ['note', scalar('VARCHAR')]], 'postgres');
    expect(result.sql).toBe('CREATE TABLE "input" (\n  "id" BIGINT NOT NULL,\n  "note" TEXT\n);');
  });

  it('maps HUGEINT to 38 digits only after a full-column check; PostgreSQL always fits', () => {
    expect(codes(pure([['h', scalar('HUGEINT')]], 'snowflake'))).toEqual(['PRECISION_LOSS']);
    expect(codes(pure([['h', scalar('HUGEINT')]], 'snowflake', [{ fits38Digits: false }]))).toEqual(['PRECISION_LOSS']);
    expect(pure([['h', scalar('HUGEINT')]], 'snowflake', [{ fits38Digits: true }]).sql).toContain('h NUMBER(38,0)');
    expect(pure([['h', scalar('HUGEINT')]], 'teradata', [{ fits38Digits: true }]).sql).toContain('h DECIMAL(38,0)');
    expect(pure([['h', scalar('HUGEINT')]], 'postgres').sql).toContain('"h" NUMERIC(39,0)');
  });

  it('refuses nanosecond timestamps, at the top level and nested', () => {
    expect(codes(pure([['t', scalar('TIMESTAMP_NS')]], 'postgres'))).toEqual(['PRECISION_LOSS']);
    expect(codes(pure([['t', list(scalar('TIMESTAMP_NS'))]], 'snowflake'))).toEqual(['PRECISION_LOSS']);
    expect(codes(pure([['t', list(scalar('TIMESTAMP_NS'))]], 'delta'))).toEqual(['PRECISION_LOSS']);
    expect(pure([['t', scalar('TIMESTAMP_MS')]], 'delta').sql).toContain('`t` TIMESTAMP_NTZ');
  });

  it('keeps nested types recursively in Delta', () => {
    const type = struct([
      { name: 'tags', type: list(scalar('VARCHAR')) },
      { name: 'price', type: scalar('DECIMAL(10,2)') },
    ]);
    expect(pure([['d', type]], 'delta').sql).toContain('`d` STRUCT<`tags`: ARRAY<STRING>, `price`: DECIMAL(10,2)>');
    expect(pure([['m', { kind: 'map', key: scalar('VARCHAR'), value: scalar('BIGINT') }]], 'delta').sql).toContain('`m` MAP<STRING, BIGINT>');
  });

  it('gives whole numbers past 64 bits from JSON an exact type in every target', async () => {
    const json = enc.encode(`[{"h":10000000000000000003},{"h":-${'9'.repeat(38)}}]`);
    const wanted: Record<Target, string> = { snowflake: 'NUMBER(38,0)', delta: 'DECIMAL(38,0)', teradata: 'DECIMAL(38,0)', postgres: 'NUMERIC(39,0)' };
    for (const target of TARGETS) {
      const result = await ddl('ids.json', json, target);
      expect(codes(result), target).toEqual([]);
      expect(sqlOf(result), target).toContain(wanted[target]);
    }
  });

  it('keeps the import warning when a JSON number was rounded', async () => {
    const result = await ddl('lossy.json', enc.encode('[{"v":1234567890123456.78}]'), 'snowflake');
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toMatchObject([{ level: 'warning', code: 'PRECISION_LOSS' }]);
  });

  it('maps JSON fractions (DOUBLE) and refuses BOOLEAN in Teradata', async () => {
    expect(sqlOf(await ddl('d.json', enc.encode('[{"v":1.5}]'), 'snowflake'))).toContain('v FLOAT');
    expect(sqlOf(await ddl('d.json', enc.encode('[{"v":1.5}]'), 'postgres'))).toContain('"v" DOUBLE PRECISION');
    expect(codes(pure([['b', scalar('BOOLEAN')]], 'teradata'))).toEqual(['TYPE_UNSUPPORTED']);
    expect(pure([['b', scalar('BOOLEAN')]], 'teradata').diagnostics[0]?.message).toContain('Change its type in the Preview tab');
  });

  it('maps the CSV types (#55) for every target, from a real import', async () => {
    const text = 'n,amount,ratio,day,at,instant\n1,129.90,1e5,2026-11-02,2026-11-02 09:15:00,2026-11-02T09:15:00+01:00\n';
    const expected: Record<Target, string> = {
      snowflake: 'n NUMBER(19,0),\n  amount NUMBER(5,2),\n  ratio FLOAT,\n  day DATE,\n  at TIMESTAMP_NTZ(6),\n  instant TIMESTAMP_TZ(6)',
      delta: '`n` BIGINT,\n  `amount` DECIMAL(5,2),\n  `ratio` DOUBLE,\n  `day` DATE,\n  `at` TIMESTAMP_NTZ,\n  `instant` TIMESTAMP',
      teradata: 'n BIGINT,\n  amount DECIMAL(5,2),\n  ratio FLOAT,\n  "day" DATE,\n  "at" TIMESTAMP(6),\n  instant TIMESTAMP(6) WITH TIME ZONE',
      postgres: '"n" BIGINT,\n  "amount" NUMERIC(5,2),\n  "ratio" DOUBLE PRECISION,\n  "day" DATE,\n  "at" TIMESTAMP(6) WITHOUT TIME ZONE,\n  "instant" TIMESTAMP(6) WITH TIME ZONE',
    };
    for (const target of TARGETS) {
      expect(sqlOf(await ddl('t.csv', enc.encode(text), target)), target).toContain(expected[target]);
    }
  });
});

describe('SQL-07 Teradata widths, measured over every record', () => {
  it('counts UTF-16 code units: 128 emoji fit in 256, 129 do not', async () => {
    const fits = await ddl('w.csv', enc.encode(`t\n${'😀'.repeat(128)}\n`), 'teradata');
    expect(fits.ok).toBe(true);
    const wide = await ddl('w.csv', enc.encode(`t\n${'😀'.repeat(129)}\n`), 'teradata');
    expect(wide.ok).toBe(false);
    expect(codes(wide)).toEqual(['TEXT_TOO_WIDE']);
    expect(sqlOf(await ddl('w.csv', enc.encode(`t\n${'😀'.repeat(129)}\n`), 'postgres'))).toContain('"t" TEXT');
  });

  it('checks nested values by their JSON length', async () => {
    const long = JSON.stringify([{ m: { tag: 'x'.repeat(250) } }]); // {"tag":"xxx…"} is 260 characters
    const wide = await ddl('n.json', enc.encode(long), 'teradata');
    expect(codes(wide)).toEqual(['TEXT_TOO_WIDE']);
  });

  it('propagates import diagnostics first', async () => {
    const result = await ddl('h.csv', enc.encode('a,A\n1,2\n'), 'postgres');
    expect(codes(result)).toEqual(['HEADER_RENAMED']);
    expect(sqlOf(result)).toContain('"A_1" BIGINT');
  });
});

describe('SQL-07 hand-edited DDL (#5)', () => {
  const snow = 'CREATE TABLE T (a NUMBER);';
  const snowRenamed = 'CREATE TABLE U (a NUMBER);';
  const delta = 'CREATE TABLE t (a DECIMAL) USING DELTA;';

  it('an unedited editor follows every change', () => {
    const draft = freshDdlDraft(snow, 'snowflake', 'orders.csv');
    expect(nextDdlDraft(draft, snowRenamed, 'snowflake', 'orders.csv')).toEqual(freshDdlDraft(snowRenamed, 'snowflake', 'orders.csv'));
    expect(nextDdlDraft(draft, delta, 'delta', 'orders.csv')).toEqual(freshDdlDraft(delta, 'delta', 'orders.csv'));
    expect(nextDdlDraft(null, snow, 'snowflake', 'orders.csv')).toEqual(freshDdlDraft(snow, 'snowflake', 'orders.csv'));
    expect(ddlEditsKept(draft, snowRenamed, 'snowflake')).toBeNull();
  });

  it('a settings change keeps hand edits and warns', () => {
    const edited = { ...freshDdlDraft(snow, 'snowflake', 'orders.csv'), text: snow + ' -- mine' };
    expect(nextDdlDraft(edited, snowRenamed, 'snowflake', 'orders.csv')).toBe(edited);
    expect(ddlEditsKept(edited, snow, 'snowflake')).toBeNull(); // nothing changed yet
    const renamed = ddlEditsKept(edited, snowRenamed, 'snowflake');
    expect(renamed).toMatchObject({ level: 'warning', code: 'DDL_EDITS_KEPT' });
    expect(renamed!.message).toContain('your edits to the earlier DDL');
    expect(nextDdlDraft(edited, delta, 'delta', 'orders.csv')).toBe(edited);
    expect(ddlEditsKept(edited, delta, 'delta')!.message).toContain('generated Databricks Delta DDL changed');
    expect(ddlEditsKept(edited, delta, 'delta')!.message).toContain('your edits to the Snowflake DDL');
    // Back to the settings the edits were made under: no warning, edits still there.
    expect(nextDdlDraft(edited, snow, 'snowflake', 'orders.csv')).toBe(edited);
    expect(ddlEditsKept(edited, snow, 'snowflake')).toBeNull();
  });

  it('keeps edits when the new target cannot be generated at all', () => {
    const edited = { ...freshDdlDraft(snow, 'snowflake', 'orders.csv'), text: 'mine' };
    expect(nextDdlDraft(edited, '', 'teradata', 'orders.csv')).toBe(edited);
  });

  it('a file with another name starts afresh, edits or not', () => {
    const edited = { ...freshDdlDraft(snow, 'snowflake', 'orders.csv'), text: 'mine' };
    expect(nextDdlDraft(edited, delta, 'delta', 'customers.csv')).toEqual(freshDdlDraft(delta, 'delta', 'customers.csv'));
  });

  it('keeps hand edits through a new import of the same file, and warns once its DDL changes (#147)', () => {
    const edited = { ...freshDdlDraft(snow, 'snowflake', 'orders.csv'), text: 'mine' };
    // While a new delimiter or column type is imported, nothing is generated yet.
    expect(nextDdlDraft(edited, '', 'snowflake', 'orders.csv')).toBe(edited);
    const reimported = 'CREATE TABLE T (a VARCHAR);';
    expect(nextDdlDraft(edited, reimported, 'snowflake', 'orders.csv')).toBe(edited);
    expect(ddlEditsKept(edited, reimported, 'snowflake')!.message).toContain('The settings or the columns changed');
    expect(ddlEditsKept(edited, reimported, 'snowflake')!.message).toContain('your edits to the earlier DDL');
    // The same file opened again with the same columns: the edits still fit, so no warning.
    expect(nextDdlDraft(edited, snow, 'snowflake', 'orders.csv')).toBe(edited);
    expect(ddlEditsKept(edited, snow, 'snowflake')).toBeNull();
  });

  it('text edited back to the generated DDL counts as unedited', () => {
    const back = { ...freshDdlDraft(snow, 'snowflake', 'orders.csv'), text: snow };
    expect(nextDdlDraft(back, snowRenamed, 'snowflake', 'orders.csv').text).toBe(snowRenamed);
  });
});
