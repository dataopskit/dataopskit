import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { executeTool, type QueryEngine } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { cellText, importFile, inputSize, releaseTable, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { displayType, parseDuckType } from '@dataopskit/tool-dat-03/types';
import { DAT07_LIMITS, dat07Tool, SAMPLE_OPTIONS, SAMPLE_PAIR, type DiffInput } from './tool.ts';
import {
  checkOptions,
  compareSchemas,
  DEFAULT_OPTIONS,
  DIFF_COMBINED_LIMIT,
  diffSelect,
  exportDiff,
  importSide,
  parseTolerance,
  planDiff,
  prepareSide,
  reconcileMeasure,
  runDiff,
  suggestKeys,
  uniqueNames,
  type DiffOptions,
} from './logic.ts';

const FIXTURES = new URL('./fixtures/', import.meta.url);
const fixture = (name: string) => ({ name, bytes: new Uint8Array(readFileSync(new URL(name, FIXTURES))) });
const enc = new TextEncoder();
const csv = (name: string, text: string) => ({ name, bytes: enc.encode(text) });
const dec = new TextDecoder();

let engine: NodeDuckDBEngine;
const open: ImportedTable[] = [];

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
}, 60_000);

afterEach(async () => {
  while (open.length > 0) await releaseTable(engine, open.pop()!);
});

afterAll(async () => {
  await engine.close();
});

async function load(left: { name: string; bytes: Uint8Array }, right: { name: string; bytes: Uint8Array }) {
  const l = await importFile(engine, left, { relation: 'left' });
  const r = await importFile(engine, right, { relation: 'right' });
  if (!l.ok || !r.ok) throw new Error(`Fixture did not import: ${JSON.stringify(l.ok ? r : l)}`);
  open.push(l.table, r.table);
  return { left: l.table, right: r.table };
}

async function diff(left: { name: string; bytes: Uint8Array }, right: { name: string; bytes: Uint8Array }, options: Partial<DiffOptions>) {
  const t = await load(left, right);
  return runDiff(engine, t.left, t.right, { ...DEFAULT_OPTIONS, ...options });
}

/** The result for two CSV texts keyed by "id". Throws with the reason when the diff is refused. */
async function diffText(left: string, right: string, options: Partial<DiffOptions> = {}) {
  const outcome = await diff(csv('l.csv', left), csv('r.csv', right), { keys: ['id'], ...options });
  if (!outcome.ok) throw new Error(outcome.diagnostics[0]!.message);
  return { ...outcome.result, plan: outcome.plan };
}

const run = (input: DiffInput, options: DiffOptions = SAMPLE_OPTIONS) => executeTool(dat07Tool, input, options, { engine });

describe('measure reconciliation (#69)', () => {
  async function totals(a: string, b: string, group = 'region') {
    const files = await load(csv('a.csv', 'region,amount\n' + a), csv('b.csv', 'region,amount\n' + b));
    return reconcileMeasure(engine, files.left, files.right, { measure: 'amount', group });
  }

  it('warns when DOUBLE and integer groups split the same number without changing the sum', async () => {
    const r = await totals('1e0,5\n', '1,6\n');
    expect(r.groups.map(g => [g.group, g.delta])).toEqual([['1', '6'], ['1.0', '-5']]);
    expect(r.overall.delta).toBe('1');
    expect(r.approximate).toBe(false);
    expect(r.groupDiagnostics).toMatchObject([{
      level: 'warning', code: 'GROUPED_AS_TEXT',
      message: expect.stringMatching(/"region".*DOUBLE.*left.*BIGINT.*right.*text/),
    }]);
  });

  it('warns for DECIMAL against DOUBLE even when some group labels match', async () => {
    const r = await totals('1.00,5\n1.25,8\n', '1e0,6\n1.25e0,10\n');
    expect(r.groups.map(g => [g.group, g.delta])).toEqual([['1.0', '6'], ['1.00', '-5'], ['1.25', '2']]);
    expect(r.groupDiagnostics).toMatchObject([{ code: 'GROUPED_AS_TEXT', message: expect.stringMatching(/DECIMAL.*DOUBLE/) }]);
  });

  it('keeps adjacent large integer IDs distinct beside a floating-point group', async () => {
    const r = await totals('9007199254740992,5\n9007199254740993,7\n', '1e0,6\n');
    expect(r.groups.map(g => [g.group, g.delta])).toEqual([['9007199254740993', '-7'], ['1.0', '6'], ['9007199254740992', '-5']]);
    expect(r.groupDiagnostics).toHaveLength(1);
  });

  it('does not warn for text IDs, matching DOUBLE types or ungrouped floating-point measures', async () => {
    const ids = await totals('001,5\n', '1,6\n');
    expect(ids.groups.map(g => g.group)).toEqual(['1', '001']);
    expect(ids.groupDiagnostics).toEqual([]);
    expect((await totals('1e0,5\n', '1e0,6\n')).groupDiagnostics).toEqual([]);
    expect((await totals('1e0,5e0\n', '1,6\n', '')).groupDiagnostics).toEqual([]);
  });

  it('matches whole and decimal groups at the same exact value', async () => {
    const result = await totals('1,5\n10,7\n', '1.00,6\n10.00,9\n');
    expect(result.groups.map((g) => g.delta)).toEqual(['2', '1']);
    expect(result.groupDiagnostics).toEqual([]);
  });

  it('counts empty typed files as zero for the overall change', async () => {
    const { left, right } = await load(csv('a.csv', 'id,amount\n1,7\n'), csv('b.csv', 'id,amount\n1,9\n'));
    const compare = () => reconcileMeasure(engine, left, right, { measure: 'amount', group: 'id' });
    await engine.query('DELETE FROM "__dok_rows_left"');
    expect((await compare()).overall.delta).toBe('9');
    await engine.query('DELETE FROM "__dok_rows_right"');
    expect((await compare()).overall.delta).toBe('0');
  });

  it('isolates an 8,000 increase with unchanged row counts and repeated keys', async () => {
    const steady = 'AMER,80\n'.repeat(900);
    const r = await totals(steady + 'EMEA,80\n'.repeat(100), steady + 'EMEA,160\n'.repeat(100));
    expect(r.overall).toMatchObject({
      left: { rows: 1000, nonNull: 1000, sum: '80000' },
      right: { rows: 1000, nonNull: 1000, sum: '88000' },
      delta: '8000',
    });
    expect(r.groups.map((g) => [g.group, g.delta])).toEqual([['EMEA', '8000'], ['AMER', '0']]);
  });

  it('shows offsetting changes even when the overall delta is zero', async () => {
    const r = await totals('EMEA,1000\nAMER,9000\n', 'EMEA,9000\nAMER,1000\n');
    expect(r.overall.delta).toBe('0');
    expect(r.groups.map((g) => g.delta)).toEqual(['-8000', '8000']);
  });

  it('separates absent groups, all-NULL measures, zero sums and a NULL group', async () => {
    const r = await totals('gone,42\nempty,\nzero,-5\nzero,5\n,3\n', 'new,10\nempty,4\nzero,0\n,4\n');
    expect(r.groups).toMatchObject([
      { group: 'gone', right: null, delta: '-42' },
      { group: 'new', left: null, delta: '10' },
      { group: null, delta: '1' },
      { group: 'zero', left: { rows: 2, nonNull: 2, sum: '0' }, delta: '0' },
      { group: 'empty', left: { rows: 1, nonNull: 0, sum: null }, delta: null },
    ]);
  });

  it('keeps integer and decimal sums beyond 2^53 exact without grouping', async () => {
    const r = await totals('A,9007199254740993\nA,1\n', 'A,9007199254740994.01\n', '');
    expect(r.approximate).toBe(false);
    expect(r.groups).toEqual([]);
    expect(r.overall.left?.sum).toBe('9007199254740994.00');
    expect(r.overall.right?.sum).toBe('9007199254740994.01');
    expect(r.overall.delta).toBe('0.01');
  });

  it('quotes column names, follows case-only matches, and handles integer sums past 2^53', async () => {
    const files = await load(csv('a.csv', 'select,"a""b"\nX,9007199254740993\nX,10\n'), csv('b.csv', 'SELECT,"A""B"\nX,9007199254740992\n'));
    const r = await reconcileMeasure(engine, files.left, files.right, { measure: 'a"b', group: 'select' });
    expect(r.overall.left?.sum).toBe('9007199254741003');
    expect(r.groups[0]).toMatchObject({ group: 'X', delta: '-11' });
    await expect(reconcileMeasure(engine, files.left, files.right, { measure: 'select', group: '' })).rejects.toThrow('numeric measure');
  });

  it('keeps the sample row-level changes separate from the full measure total', async () => {
    const files = await load(SAMPLE_PAIR.left(), SAMPLE_PAIR.right());
    const r = await reconcileMeasure(engine, files.left, files.right, { measure: 'amount', group: 'customer' });
    expect(r.overall.delta).toBe('142.00');
    expect(r.groups.slice(0, 3).map((g) => g.delta)).toEqual(['99.99', '42.00', '0.01']);
  });

  it('marks a floating-point comparison as approximate', async () => {
    const r = await totals('A,1e2\n', 'A,90\n');
    expect(r.approximate).toBe(true);
    expect(r.overall.delta).toBe('-10.0');
    expect((await totals('A,90\n', 'A,1e2\n')).approximate).toBe(true);
  });

  it('refuses a group column that is missing from either file', async () => {
    await expect(totals('A,1\n', 'A,1\n', 'nope')).rejects.toThrow('optional group');
  });

  it('says the list is cut only when it is', async () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => `r${i},1\n`).join('');
    for (const [n, truncated] of [[1, false], [50, false], [51, true]] as const) {
      expect(await totals(rows(n), rows(n)), `${n} groups`).toMatchObject({ truncated, groups: { length: Math.min(n, 50) } });
    }
  });

  it('bounds the preview after sorting while retaining every group in the total', async () => {
    const r = await totals('A,0\n', Array.from({ length: 60 }, (_, i) => `r${i},${i}\n`).join(''));
    expect(r.truncated).toBe(true);
    expect(r.groups).toHaveLength(50);
    expect(r.groups[0]?.delta).toBe('59');
    expect(r.overall.delta).toBe('1770');
  });
});

describe('DAT-07 sample (orders_before.csv vs orders_after.csv)', () => {
  it('finds the added, removed, changed and null-difference rows', async () => {
    const result = await run({ left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { summary, schema, changed, removed, added } = result.output;
    expect(schema.added).toEqual([{ name: 'currency', type: 'VARCHAR' }]);
    expect(schema.removed).toEqual([]);
    expect(schema.typeChanged).toEqual([]);
    expect(summary).toMatchObject({ leftRows: 8, rightRows: 9, removed: 1, added: 2, changed: 3, unchanged: 4 });
    expect(Object.fromEntries(summary.columns.map((c) => [c.name, c.changed]))).toEqual({
      customer: 0,
      status: 1,
      amount: 1,
      discount: 1,
      shipped_on: 1,
    });
    // Keys print exactly: these are past 2^53.
    expect(removed.rows).toEqual([['9007199254740996', 'SYNTH_C004', 'cancelled', '0.00', null, null]]);
    expect(added.rows.map((r) => r[0])).toEqual(['9007199254741001', '9007199254741002']);
    expect(added.columns).toEqual(['order_id', 'customer', 'status', 'amount', 'discount', 'shipped_on', 'currency']);
    expect(changed.columns).toEqual(['order_id', 'status', 'amount', 'discount', 'shipped_on']);
    expect(changed.rows.map((r) => r[0])).toEqual(['9007199254740994', '9007199254740997', '9007199254740998']);
    // 994: status pending → shipped, shipped_on NULL → date.
    expect(changed.before![0]).toEqual(['9007199254740994', 'pending', '89.90', null, null]);
    expect(changed.rows[0]).toEqual(['9007199254740994', 'shipped', '89.90', null, '2026-11-06']);
    expect(changed.changed![0]).toEqual([false, true, false, false, true]);
    // 998: discount NULL → 0.00, a null difference.
    expect(changed.changed![2]).toEqual([false, false, false, true, false]);
  });

  it('counts NULL vs NULL as changed when NULLs are distinct', async () => {
    const result = await run({ left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() }, { ...SAMPLE_OPTIONS, nulls: 'distinct' });
    // 9007199254741000 has NULL discount and shipped_on on both sides.
    expect(result.ok && result.output.summary).toMatchObject({ changed: 4, unchanged: 3 });
  });

  it('treats 2210.45 → 2210.46 as unchanged within an absolute tolerance of 0.01', async () => {
    const result = await run({ left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() }, { ...SAMPLE_OPTIONS, absTolerance: '0.01' });
    expect(result.ok && result.output.summary).toMatchObject({ changed: 2, unchanged: 5 });
    const stricter = await run({ left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() }, { ...SAMPLE_OPTIONS, absTolerance: '0.009' });
    expect(stricter.ok && stricter.output.summary.changed).toBe(3);
  });

  it('suggests order_id as the key when none is given', async () => {
    const result = await run({ left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() }, { ...SAMPLE_OPTIONS, keys: [] });
    expect(result.ok && result.output.options.keys).toEqual(['order_id']);
  });

  it('releases both relations when it finishes', async () => {
    await run({ left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() });
    await expect(engine.query('SELECT * FROM "left"')).rejects.toThrow();
    await expect(engine.query('SELECT * FROM "__dok_rows_right"')).rejects.toThrow();
  });

  it('returns READER_UNAVAILABLE without an engine', async () => {
    const result = await executeTool(dat07Tool, { left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() }, SAMPLE_OPTIONS);
    expect(result.diagnostics.map((d) => d.code)).toEqual(['READER_UNAVAILABLE']);
  });
});

describe('DAT-07 schemas and keys', () => {
  it('reports added, removed and type-changed columns', async () => {
    const { left, right } = await load(fixture('schema_left.csv'), fixture('schema_right.csv'));
    const schema = compareSchemas(left, right);
    expect(schema.removed).toEqual([{ name: 'legacy_code', type: 'VARCHAR' }]);
    expect(schema.added).toEqual([{ name: 'region', type: 'VARCHAR' }]);
    expect(schema.typeChanged.map((c) => [c.name, c.left, c.right, c.comparison])).toEqual([['qty', 'BIGINT', 'VARCHAR', 'text']]);
    expect(suggestKeys(schema)).toEqual(['id']);
  });

  it('compares a type-changed column as text and says so', async () => {
    const outcome = await diff(fixture('schema_left.csv'), fixture('schema_right.csv'), { keys: ['id'] });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const { summary, diagnostics } = outcome.result;
    expect(summary).toMatchObject({ removed: 1, added: 1, changed: 1, unchanged: 1 });
    expect(diagnostics).toMatchObject([{ level: 'warning', code: 'COMPARED_AS_TEXT', message: expect.stringContaining('"qty" is BIGINT on the left and VARCHAR on the right') }]);
    expect(outcome.result.changed.before![0]).toEqual(['2', '7']);
    expect(outcome.result.changed.rows[0]).toEqual(['2', 'seven']);
  });

  it('refuses a key column that is missing on one side', async () => {
    const outcome = await diff(fixture('schema_left.csv'), fixture('schema_right.csv'), { keys: ['legacy_code'] });
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.diagnostics.map((d) => d.code)).toEqual(['KEY_MISSING']);
    expect(!outcome.ok && outcome.diagnostics[0]!.message).toContain('only in the left file');
    const other = await diff(fixture('decimals_before.csv'), fixture('key_missing_right.csv'), { keys: ['weight'] });
    expect(!other.ok && other.diagnostics[0]!.message).toContain('only in the left file');
  });

  it('refuses no key, too many keys, a repeated key and a bad tolerance', () => {
    const schema = compareSchemas({ columns: [] }, { columns: [] });
    expect(checkOptions(schema, DEFAULT_OPTIONS).map((d) => d.code)).toEqual(['NO_KEY']);
    const named = { columns: ['a', 'b'].map((name) => ({ name, type: { kind: 'scalar', name: 'BIGINT' } as const, required: false })) };
    const both = compareSchemas(named, named);
    expect(checkOptions(both, { ...DEFAULT_OPTIONS, keys: ['a', 'a'] }).map((d) => d.code)).toEqual(['NO_KEY']);
    expect(checkOptions(both, { ...DEFAULT_OPTIONS, keys: ['a'], absTolerance: '-1', relTolerance: '1e-3' }).map((d) => d.code)).toEqual([
      'BAD_TOLERANCE',
      'BAD_TOLERANCE',
    ]);
    expect(checkOptions(both, { ...DEFAULT_OPTIONS, keys: ['a'], absTolerance: ' 0.5 ' })).toEqual([]);
  });

  it('accepts eight keys, and says what is wrong with the ones it refuses', () => {
    const names = Array.from({ length: 9 }, (_, i) => `c${i}`);
    const table = (...columns: string[]) => ({ columns: columns.map((name) => ({ name, type: parseDuckType('VARCHAR'), required: false })) });
    const schema = compareSchemas(table(...names, 'l'), table(...names, 'r'));
    const check = (options: Partial<DiffOptions>) => checkOptions(schema, { ...DEFAULT_OPTIONS, keys: ['c0'], ...options });
    const problem = (code: string, part: string) => ({ level: 'error', code, message: expect.stringContaining(part) });
    expect(check({ keys: names.slice(0, 8) })).toEqual([]);
    expect(check({ keys: names })).toEqual([problem('NO_KEY', 'at most 8')]);
    expect(check({ keys: [] })).toEqual([problem('NO_KEY', 'at least one')]);
    expect(check({ keys: ['c0', 'c0'] })).toEqual([problem('NO_KEY', 'twice')]);
    expect(check({ keys: ['l', 'r', 'z'] })).toEqual([
      problem('KEY_MISSING', '"l" is only in the left file'),
      problem('KEY_MISSING', '"r" is only in the right file'),
      problem('KEY_MISSING', '"z" is in neither file'),
    ]);
    expect(check({ nulls: 'x' as never, absTolerance: 'x', relTolerance: 'x' })).toEqual([
      problem('BAD_TOLERANCE', 'absolute'),
      problem('BAD_TOLERANCE', 'relative'),
      problem('BAD_OPTION', 'NULLs'),
    ]);
  });

  it('parses tolerances as decimal text, never as floats', () => {
    expect(parseTolerance('')).toEqual({ ok: true, value: null, scale: 0 });
    expect(parseTolerance('0.010')).toEqual({ ok: true, value: '0.010', scale: 3 });
    expect(parseTolerance('12')).toEqual({ ok: true, value: '12', scale: 0 });
    for (const bad of ['-1', '1e3', '.5', '1.', 'NaN', 'Infinity', '0.1234567890123456789', '1;DROP']) expect(parseTolerance(bad).ok, bad).toBe(false);
  });

  it('matches column names that differ only in case', async () => {
    const outcome = await diff(csv('a.csv', 'ID,Amount\n1,5\n'), csv('b.csv', 'id,amount\n1,6\n'), { keys: ['ID'] });
    expect(outcome.ok && outcome.result.summary).toMatchObject({ changed: 1, removed: 0, added: 0 });
    expect(outcome.ok && outcome.result.schema.added).toEqual([]);
  });

  it('uses several key columns together', async () => {
    const left = csv('l.csv', 'region,id,v\nEU,1,a\nUS,1,b\n');
    const right = csv('r.csv', 'region,id,v\nEU,1,a\nUS,1,c\nUS,2,d\n');
    const one = await diff(left, right, { keys: ['id'] });
    expect(!one.ok && one.diagnostics[0]!.code).toBe('DUPLICATE_KEYS');
    const two = await diff(left, right, { keys: ['region', 'id'] });
    expect(two.ok && two.result.summary).toMatchObject({ changed: 1, unchanged: 1, added: 1, removed: 0 });
  });
});

describe('DAT-07 duplicate keys', () => {
  it('refuses rather than multiply rows, and names the duplicates', async () => {
    const outcome = await diff(fixture('duplicate_keys_left.csv'), fixture('duplicate_keys_right.csv'), { keys: ['id'] });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.diagnostics.map((d) => d.code)).toEqual(['DUPLICATE_KEYS']);
    expect(outcome.diagnostics[0]!.message).toContain('the left file has 2 key values on 5 records');
    expect(outcome.diagnostics[0]!.message).toContain('"2" ×2; "4" ×3');
    expect(outcome.diagnostics[0]!.message).not.toContain('right file');
  });

  it('names repeated keys on either side, also when the two key types differ', async () => {
    await expect(diffText('id\n0.50\n0.50\n', 'id\nx\n')).rejects.toThrow('the left file has 1 key value on 2 records (for example "0.50" ×2)');
    await expect(diffText('id\n0.50\n', 'id\nx\nx\n')).rejects.toThrow('the right file has 1 key value on 2 records (for example "x" ×2)');
    const both = diffText('id,k\n1,1\n1,1\n', 'id,k\n2,2\n2,2\n', { keys: ['id', 'k'] });
    await expect(both).rejects.toThrow(/"id", "k".*the left file has 1 key value on 2 records \(for example "1", "1" ×2\), and the right file has 1 key value on 2 records \(for example "2", "2" ×2\)/);
  });

  it('counts NULL keys as duplicates only when NULL = NULL', async () => {
    const left = csv('l.csv', 'id,v\n,a\n,b\n1,c\n');
    const right = csv('r.csv', 'id,v\n1,c\n');
    const equal = await diff(left, right, { keys: ['id'] });
    expect(!equal.ok && equal.diagnostics[0]!.message).toContain('NULL ×2');
    const distinct = await diff(left, right, { keys: ['id'], nulls: 'distinct' });
    expect(distinct.ok && distinct.result.summary).toMatchObject({ removed: 2, added: 0, unchanged: 1 });
    expect(distinct.ok && distinct.result.diagnostics.map((d) => d.code)).toEqual(['NULL_KEYS']);
  });

  it('notes NULL keys only when they stop a match', async () => {
    const withNull = 'id,v\n,a\n1,b\n';
    expect((await diffText(withNull, withNull, { nulls: 'distinct' })).diagnostics).toEqual([
      { level: 'warning', code: 'NULL_KEYS', message: expect.stringContaining('1 left record and 1 right record') },
    ]);
    expect((await diffText(withNull, withNull)).diagnostics).toEqual([]);
    expect((await diffText('id,v\n1,b\n', 'id,v\n1,b\n', { nulls: 'distinct' })).diagnostics).toEqual([]);
  });

  it('matches NULL keys to each other when NULL = NULL', async () => {
    const outcome = await diff(csv('l.csv', 'id,v\n,a\n1,b\n'), csv('r.csv', 'id,v\n,z\n1,b\n'), { keys: ['id'] });
    expect(outcome.ok && outcome.result.summary).toMatchObject({ changed: 1, unchanged: 1, removed: 0, added: 0 });
  });
});

describe('DAT-07 exact numbers', () => {
  it('sees a difference of 1 past 2^53 and at the BIGINT limits', async () => {
    const outcome = await diff(fixture('big_integers_before.csv'), fixture('big_integers_after.csv'), { keys: ['id'] });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.summary).toMatchObject({ changed: 3, unchanged: 0 });
    expect(outcome.result.changed.before!.map((r) => r[1])).toEqual(['9223372036854775807', '9007199254740993', '-9223372036854775808']);
    expect(outcome.result.changed.rows.map((r) => r[1])).toEqual(['9223372036854775806', '9007199254740992', '9223372036854775807']);
  });

  it('applies an integer tolerance without overflow at the BIGINT limits', async () => {
    const outcome = await diff(fixture('big_integers_before.csv'), fixture('big_integers_after.csv'), { keys: ['id'], absTolerance: '1' });
    // ±1 rows are within; min → max differs by 2^64 - 1.
    expect(outcome.ok && outcome.result.summary).toMatchObject({ changed: 1, unchanged: 2 });
  });

  it('applies an absolute DECIMAL tolerance exactly, including at the boundary and past DOUBLE precision', async () => {
    const outcome = await diff(fixture('decimals_before.csv'), fixture('decimals_after.csv'), { keys: ['sku'], absTolerance: '0.01' });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // A 0.004 within, B 0.010 at the boundary (within), C 0.011 outside, D same, E 0.010 on a 17-digit value (within).
    expect(outcome.result.summary).toMatchObject({ changed: 1, unchanged: 4 });
    expect(outcome.result.changed.rows.map((r) => r[0])).toEqual(['C']);
    const none = await diff(fixture('decimals_before.csv'), fixture('decimals_after.csv'), { keys: ['sku'] });
    expect(none.ok && none.result.changed.rows.map((r) => [r[0], r[1]])).toEqual([
      ['A', '10.004'],
      ['B', '20.010'],
      ['C', '30.011'],
      ['E', '99999999999999.989'],
    ]);
  });

  it('never lets a tolerance with more decimal places than the columns make equal values differ', async () => {
    // 23 integer digits fit DECIMAL(38, 2) but not DECIMAL(38, 18), the tolerance's scale.
    const left = csv('l.csv', 'id,v\n1,12345678901234567890123.5\n2,12345678901234567890123.5\n3,12345678901234567890123.5\n');
    const right = csv('r.csv', 'id,v\n1,12345678901234567890123.50\n2,12345678901234567890123.51\n3,12345678901234567890123.53\n');
    const none = await diff(left, right, { keys: ['id'] });
    expect(none.ok && none.result.summary).toMatchObject({ changed: 2, unchanged: 1 });
    const tiny = await diff(left, right, { keys: ['id'], absTolerance: '0.000000000000000001' });
    expect(tiny.ok && tiny.result.summary).toMatchObject({ changed: 2, unchanged: 1 });
    // A difference of 0.01 is within 0.010000000000000001 and outside 0.009999999999999999, at any size.
    const within = await diff(left, right, { keys: ['id'], absTolerance: '0.010000000000000001' });
    expect(within.ok && within.result.changed.rows.map((r) => cellText(r[0]))).toEqual(['3']);
    const outside = await diff(left, right, { keys: ['id'], absTolerance: '0.009999999999999999' });
    expect(outside.ok && outside.result.changed.rows.map((r) => cellText(r[0]))).toEqual(['2', '3']);
    // A difference too large for any tolerance is still outside it.
    const huge = await diff(csv('a.csv', 'id,v\n1,-99999999999999999999999999999999999999\n'), csv('b.csv', 'id,v\n1,9999999999999999999999999999999999999.5\n'), {
      keys: ['id'],
      absTolerance: '99999999999999999999.000000000000000001',
    });
    expect(huge.ok && huge.result.summary).toMatchObject({ changed: 1 });
  });

  it('only tolerates finite differences in the summary, preview and CSV export', async () => {
    const cases = [
      ['NaN', '2.5'], ['2.5', 'NaN'], ['inf', '2.5'], ['2.5', 'inf'],
      ['-inf', '2.5'], ['2.5', '-inf'], ['-inf', 'inf'], ['inf', '-inf'],
      [null, '2.5'], ['2.5', null], ['2.5', '5'],
      ['NaN', 'NaN'], ['inf', 'inf'], ['-inf', '-inf'], [null, null], ['100', '100.5'],
    ];
    const parquet = async (side: 0 | 1) => {
      const rows = cases.map((pair, i) => '(' + i + ', ' + (pair[side] === null ? 'NULL' : "'" + pair[side] + "'") + ')');
      const file = await engine.exportQuery('SELECT id, v::DOUBLE AS v FROM (VALUES ' + rows.join(',') + ') t(id, v)', 'parquet');
      return { name: side + '.parquet', bytes: file.bytes };
    };
    const outcome = await diff(await parquet(0), await parquet(1), { keys: ['id'], relTolerance: '0.01' });
    if (!outcome.ok) throw new Error('diff failed');
    const changed = Array.from({ length: 11 }, (_, i) => i);
    expect(outcome.result.summary).toMatchObject({ changed: 11, unchanged: 5 });
    expect(outcome.result.changed.rows.map((r) => r[0])).toEqual(changed);
    const file = await exportDiff(engine, outcome.plan, 'csv');
    if (!file.ok) throw new Error('export failed');
    const lines = dec.decode(file.file.bytes).trimEnd().split('\n').slice(1);
    expect(lines.map((s) => s.split(',').slice(0, 3))).toEqual(changed.map((id) => ['changed', String(id), 'v']));
  });

  it('exports formula-like names and values unchanged', async () => {
    const outcome = await diff(csv('l.csv', 'id,=note\n1,=1+1\n'), csv('r.csv', 'id,=note\n1,@x\n'), { keys: ['id'] });
    if (!outcome.ok) throw new Error('diff failed');
    const file = await exportDiff(engine, outcome.plan, 'csv');
    if (!file.ok) throw new Error('export failed');
    expect(dec.decode(file.file.bytes)).toBe('diff_status,id,changed_columns,=note (left),=note (right)\nchanged,1,=note,=1+1,@x\n');
  });

  it('applies an absolute tolerance to DOUBLE, and to DOUBLE against DECIMAL', async () => {
    for (const [l, r] of [['1.0e0', '1.05e0'], ['1.0e0', '1.05'], ['1.05', '1.0e0']] as const) {
      const changed = async (absTolerance: string) => (await diffText(`id,v\n1,${l}\n`, `id,v\n1,${r}\n`, { absTolerance })).summary.changed;
      expect([await changed('0.1'), await changed('0.01')], `${l} ${r}`).toEqual([0, 1]);
    }
  });

  it('does not round a DOUBLE to the other column before applying the tolerance', async () => {
    const changed = async (absTolerance: string) => (await diffText('id,v\n1,1\n', 'id,v\n1,1.4e0\n', { absTolerance })).summary.changed;
    expect([await changed('0.1'), await changed('0.5')]).toEqual([1, 0]);
  });

  it('accepts a value within either tolerance when both are set', async () => {
    const r = await diffText('id,v\n1,1.00\n2,1000.00\n3,10.00\n', 'id,v\n1,1.05\n2,1005.00\n3,11.00\n', { absTolerance: '0.1', relTolerance: '0.01' });
    expect(r.changed.rows.map((row) => cellText(row[0]))).toEqual(['3']);
  });

  it('never reads text that looks like a number as a number', async () => {
    expect((await diffText('id,v\n1,1.20\n2,x\n', 'id,v\n1,1.2\n2,x\n')).summary).toMatchObject({ changed: 1, unchanged: 1 });
  });

  it('applies a relative tolerance', async () => {
    const outcome = await diff(fixture('decimals_before.csv'), fixture('decimals_after.csv'), { keys: ['sku'], relTolerance: '0.0004' });
    // A 0.004/10.004 = 0.0004 (within), B 0.0005, C 0.00037 (within), E tiny (within).
    expect(outcome.ok && outcome.result.changed.rows.map((r) => r[0])).toEqual(['B']);
  });

  it('compares BIGINT against DECIMAL exactly', async () => {
    const outcome = await diff(csv('l.csv', 'id,v\n1,9007199254740993\n2,5\n'), csv('r.csv', 'id,v\n1,9007199254740993.00\n2,5.01\n'), { keys: ['id'] });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.schema.typeChanged.map((c) => c.comparison)).toEqual(['exact']);
    expect(outcome.result.summary).toMatchObject({ changed: 1, unchanged: 1 });
    expect(outcome.result.diagnostics).toEqual([]);
  });

  it('tells apart whole numbers past 64 bits from JSON, as values, keys and totals', async () => {
    const l = csv('l.json', '[{"id":1,"v":10000000000000000003},{"id":2,"v":7}]');
    const r = csv('r.json', '[{"id":1,"v":10000000000000000002},{"id":2,"v":7}]');
    const outcome = await diff(l, r, { keys: ['id'] });
    expect(outcome.ok && outcome.result.summary).toMatchObject({ changed: 1, unchanged: 1 });
    expect(outcome.ok && outcome.result.changed.rows[0]).toEqual(['1', '10000000000000000002']);
    expect(outcome.ok && outcome.result.diagnostics).toEqual([]);
    const byValue = await diff(l, r, { keys: ['v'] });
    expect(byValue.ok && byValue.result.summary).toMatchObject({ removed: 1, added: 1, unchanged: 1 });
    const files = await load(l, r);
    const totals = await reconcileMeasure(engine, files.left, files.right, { measure: 'v', group: '' });
    expect(totals).toMatchObject({ approximate: false, overall: { delta: '-1' } });
  });

  it('compares them exactly with a file whose numbers all fit 64 bits, or a CSV that kept them as text', async () => {
    const l = csv('l.json', '[{"id":1,"v":10000000000000000003},{"id":2,"v":7}]');
    const bigint = await diff(l, csv('r.json', '[{"id":1,"v":5},{"id":2,"v":7}]'), { keys: ['id'] });
    expect(bigint.ok && bigint.result.summary).toMatchObject({ changed: 1, unchanged: 1 });
    const text = await diff(l, csv('r.csv', 'id,v\n1,10000000000000000003\n2,7\n'), { keys: ['id'] });
    expect(text.ok && text.result.summary).toMatchObject({ changed: 0, unchanged: 2 });
  });

  it('warns on import when JSON numbers were rounded, since the rows then look the same', async () => {
    const t = await load(csv('l.json', '[{"id":1,"v":9007199254740993},{"id":2,"v":1.25}]'), csv('r.json', '[{"id":1,"v":9007199254740992},{"id":2,"v":1.25}]'));
    const outcome = await runDiff(engine, t.left, t.right, { ...DEFAULT_OPTIONS, keys: ['id'] });
    expect(outcome.ok && outcome.result.summary.changed).toBe(0);
    expect(t.left.diagnostics).toMatchObject([{ level: 'warning', code: 'PRECISION_LOSS' }]);
    expect(t.right.diagnostics).toEqual([]);
  });

  it('warns when comparing as DOUBLE rounds a value that neither file rounded', async () => {
    // 2^53 + 1 is exact as BIGINT, and 2^53 is exact as DOUBLE, so neither import has anything to say.
    const l = csv('l.json', '[{"id":1,"v":9007199254740993},{"id":2,"v":7}]');
    const r = csv('r.json', '[{"id":1,"v":9007199254740992},{"id":2,"v":7},{"id":3,"v":1.25}]');
    for (const [left, right, side] of [[l, r, 'left'], [r, l, 'right']] as const) {
      const t = await load(left, right);
      expect([...t.left.diagnostics, ...t.right.diagnostics]).toEqual([]);
      const outcome = await runDiff(engine, t.left, t.right, { ...DEFAULT_OPTIONS, keys: ['id'] });
      expect(outcome.ok && outcome.result.summary.changed).toBe(0);
      expect(outcome.ok && outcome.result.diagnostics).toMatchObject([{ level: 'warning', code: 'COMPARED_AS_DOUBLE' }]);
      expect(outcome.ok && outcome.result.diagnostics[0]!.message).toContain(`1 value on the ${side} has more digits than that and is rounded first`);
    }
  });

  it('warns about the column that was rounded, and only that one', async () => {
    const r = await diffText('id,a,b\n1,1,9007199254740993\n2,2,9007199254740995\n', 'id,a,b\n1,1.0e0,1.0e0\n2,2.0e0,2.0e0\n');
    expect(r.diagnostics).toEqual([
      { level: 'info', code: 'COMPARED_AS_DOUBLE', message: expect.stringContaining('"a" is BIGINT on the left and DOUBLE on the right') },
      { level: 'warning', code: 'COMPARED_AS_DOUBLE', message: expect.stringMatching(/"b" is BIGINT on the left and DOUBLE on the right.* 2 values on the left have/) },
    ]);
  });

  it('checks DECIMAL the same way, and stays a note when every value survives', async () => {
    const level = async (left: string, right: string) => {
      const outcome = await diff(csv('l.csv', left), csv('r.json', right), { keys: ['id'] });
      return outcome.ok ? outcome.result.diagnostics.map((d) => `${d.level} ${d.code}`) : outcome.diagnostics;
    };
    const money = '[{"id":1,"v":129.9},{"id":2,"v":0.5}]';
    expect(await level('id,v\n1,1234567890123456.78\n2,0.50\n', money)).toEqual(['warning COMPARED_AS_DOUBLE']);
    // DECIMAL(27,15): wide enough to check, but both values survive.
    expect(await level('id,v\n1,123456789012.5\n2,0.123456789012345\n', money)).toEqual(['info COMPARED_AS_DOUBLE']);
    expect(await level('id,v\n1,129.90\n2,0.50\n', money)).toEqual(['info COMPARED_AS_DOUBLE']);
    expect(await level('id,v\n1,9007199254740992\n2,\n', money)).toEqual(['info COMPARED_AS_DOUBLE']);
    // The ends of BIGINT, whose double is outside BIGINT.
    expect(await level('id,v\n1,9223372036854775807\n2,-9223372036854775808\n', money)).toEqual(['warning COMPARED_AS_DOUBLE']);
  });

  it('compares DOUBLE against DECIMAL as DOUBLE and says so', async () => {
    const outcome = await diff(csv('l.csv', 'id,v\n1,1.5e0\n'), csv('r.csv', 'id,v\n1,1.50\n'), { keys: ['id'] });
    expect(outcome.ok && outcome.result.summary.unchanged).toBe(1);
    expect(outcome.ok && outcome.result.diagnostics.map((d) => d.code)).toEqual(['COMPARED_AS_DOUBLE']);
  });

  it('matches keys of different types as text, and says so', async () => {
    const outcome = await diff(csv('l.csv', 'id,v\n1,a\n2,b\n'), csv('r.csv', 'id,v\n1,a\nX9,b\n'), { keys: ['id'] });
    expect(outcome.ok && outcome.result.summary).toMatchObject({ unchanged: 1, removed: 1, added: 1 });
    expect(outcome.ok && outcome.result.diagnostics.map((d) => [d.code, d.message.slice(0, 13)])).toEqual([['KEY_TYPE_MISMATCH', 'The key "id" ']]);
  });

  it('says why BIGINT keys against DECIMAL keys match nothing (#5)', async () => {
    const outcome = await diff(csv('l.csv', 'id,v\n1,a\n2,b\n'), csv('r.csv', 'id,v\n1.00,a\n2.00,b\n'), { keys: ['id'] });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.summary).toMatchObject({ unchanged: 0, removed: 2, added: 2 });
    expect(outcome.result.diagnostics.map((d) => d.code)).toEqual(['KEY_TYPE_MISMATCH']);
    expect(outcome.result.diagnostics[0]).toMatchObject({ level: 'warning', message: expect.stringContaining('such as 1 and 1.00') });
  });

  it('INTEGER keys against BIGINT keys match exactly, with no key note', async () => {
    const outcome = await diff(csv('l.csv', 'id,v\n1,a\n'), csv('r.csv', 'id,v\n1,a\n9007199254740993,b\n'), { keys: ['id'] });
    expect(outcome.ok && outcome.result.summary).toMatchObject({ unchanged: 1, added: 1 });
    expect(outcome.ok && outcome.result.diagnostics).toEqual([]);
  });
});

describe('DAT-07 decimals between -1 and 1', () => {
  // DuckDB writes DECIMAL(2,2) 0.25 as ".25" when it casts it to text; these compared as text.
  const typesOf = (t: ImportedTable) => t.columns.map((c) => displayType(c.type));

  it('compares a DECIMAL(2,2) column with a text column by the text in both files', async () => {
    const left = csv('l.csv', 'id,discount\n1,0.10\n2,0.25\n3,0.50\n');
    const right = csv('r.csv', 'id,discount\n1,0.10\n2,0.25\n3,n/a\n');
    const files = await load(left, right);
    expect([typesOf(files.left)[1], typesOf(files.right)[1]]).toEqual(['DECIMAL(2,2)', 'VARCHAR']);
    const outcome = await runDiff(engine, files.left, files.right, { ...DEFAULT_OPTIONS, keys: ['id'] });
    if (!outcome.ok) throw new Error('diff failed');
    expect(outcome.result.summary).toMatchObject({ changed: 1, unchanged: 2 });
    expect(outcome.result.changed.before!.map((r) => r.map((v) => cellText(v)))).toEqual([['3', '0.50']]);
    expect(outcome.result.diagnostics.map((d) => d.code)).toEqual(['COMPARED_AS_TEXT']);
    const file = await exportDiff(engine, outcome.plan, 'csv');
    if (!file.ok) throw new Error('export failed');
    expect(dec.decode(file.file.bytes)).toBe('diff_status,id,changed_columns,discount (left),discount (right)\nchanged,3,discount,0.50,n/a\n');
  });

  it('keeps the text a person wrote: .25 in a text column is not 0.25', async () => {
    const outcome = await diff(csv('l.csv', 'id,r\n1,0.25\n2,-0.05\n'), csv('r.csv', 'id,r\n1,.25\n2,-0.05\n3,n/a\n'), { keys: ['id'] });
    if (!outcome.ok) throw new Error('diff failed');
    expect(outcome.result.summary).toMatchObject({ changed: 1, unchanged: 1, added: 1 });
    expect(outcome.result.changed.rows.map((r) => r.map((v) => cellText(v)))).toEqual([['1', '.25']]);
    expect(outcome.result.changed.before!.map((r) => r.map((v) => cellText(v)))).toEqual([['1', '0.25']]);
  });

  it('matches DECIMAL(2,2) keys with DECIMAL(3,2) keys, with no key note', async () => {
    const outcome = await diff(csv('l.csv', 'rate,v\n0.25,a\n0.50,b\n-0.05,c\n0.00,d\n'), csv('r.csv', 'rate,v\n0.25,a\n1.50,b\n-0.05,x\n0,d\n'), { keys: ['rate'] });
    if (!outcome.ok) throw new Error('diff failed');
    // The right file's 0 is DECIMAL(3,2) 0.00, the same number at the same scale as the left's 0.00.
    expect(outcome.result.summary).toMatchObject({ unchanged: 2, changed: 1, removed: 1, added: 1 });
    expect(outcome.result.diagnostics).toEqual([]);
    expect(outcome.result.removed.rows.map((r) => r.map((v) => cellText(v)))).toEqual([['0.50', 'b']]);
    expect(outcome.result.added.rows.map((r) => r.map((v) => cellText(v)))).toEqual([['1.50', 'b']]);
  });

  it('matches DECIMAL(2,2) keys with text keys written the same way', async () => {
    const outcome = await diff(csv('l.csv', 'k,v\n0.25,a\n0.50,b\n'), csv('r.csv', 'k,v\n0.25,a\n.50,b\nx,c\n'), { keys: ['k'] });
    if (!outcome.ok) throw new Error('diff failed');
    expect(outcome.result.summary).toMatchObject({ unchanged: 1, removed: 1, added: 2 });
    // 0.25 is written the same way in both files; the text .50 is not 0.50.
    expect(outcome.result.removed.rows.map((r) => r.map((v) => cellText(v)))).toEqual([['0.50', 'b']]);
    expect(outcome.result.added.rows.map((r) => r.map((v) => cellText(v)))).toEqual([['.50', 'b'], ['x', 'c']]);
    expect(outcome.result.diagnostics.map((d) => d.code)).toEqual(['KEY_TYPE_MISMATCH']);
  });

  it('names repeated decimal keys with their zero', async () => {
    const outcome = await diff(csv('l.csv', 'rate,v\n0.50,a\n0.50,b\n-0.05,c\n-0.05,d\n'), csv('r.csv', 'rate,v\n0.50,a\n'), { keys: ['rate'] });
    expect(!outcome.ok && outcome.diagnostics[0]!.message).toContain('"0.50" ×2; "-0.05" ×2');
  });

  it('labels and groups decimal measure groups by their value', async () => {
    const files = await load(csv('a.csv', 'g,amount\n0.25,5\n0.00,1\n'), csv('b.csv', 'g,amount\n0.25,7\n0.00,1\n'));
    const same = await reconcileMeasure(engine, files.left, files.right, { measure: 'amount', group: 'g' });
    expect(same.groups.map((g) => [g.group, g.delta])).toEqual([['0.25', '2'], ['0.00', '0']]);
    const mixed = await load(csv('c.csv', 'g,amount\n0.25,5\n0.00,1\n'), csv('d.csv', 'g,amount\n0.25,7\n0.00,4\n1.50,1\n'));
    const exact = await reconcileMeasure(engine, mixed.left, mixed.right, { measure: 'amount', group: 'g' });
    expect(exact.groups.map((g) => [g.group, g.delta])).toEqual([['0', '3'], ['0.25', '2'], ['1.5', '1']]);
  });
});

describe('DAT-07 empty files', () => {
  it('refuses an empty file with DAT-03 diagnostic', async () => {
    const result = await run({ left: fixture('empty.csv'), right: SAMPLE_PAIR.right() });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]!.path).toBe('left');
    expect(result.diagnostics[0]!.message).toMatch(/^Left file: /);
  });

  it('says which file has a first row that looks like data (#131)', async () => {
    const result = await run({ left: csv('l.csv', 'id,7\n1,a\n'), right: csv('r.csv', '1,7\n2,8\n') }, { ...SAMPLE_OPTIONS, keys: ['7'] });
    const notes = result.diagnostics.filter((d) => d.code === 'DATA_IN_HEADER');
    expect(notes).toEqual([expect.objectContaining({ level: 'warning', path: 'right', message: expect.stringMatching(/^Right file: The first row looks like data, not column names: "1", "7"\. /) })]);
  });

  it('compares a header-only file: every row is added', async () => {
    const outcome = await diff(fixture('header_only.csv'), csv('r.csv', 'id,amount\n1,2.50\n2,3.00\n'), { keys: ['id'] });
    expect(outcome.ok && outcome.result.summary).toMatchObject({ leftRows: 0, rightRows: 2, added: 2, removed: 0, changed: 0, unchanged: 0 });
  });

  it('compares when no column but the key is shared', async () => {
    const outcome = await diff(csv('l.csv', 'id,a\n1,x\n'), csv('r.csv', 'id,b\n1,y\n2,z\n'), { keys: ['id'] });
    expect(outcome.ok && outcome.result.summary).toMatchObject({ unchanged: 1, added: 1, changed: 0 });
    expect(outcome.ok && outcome.result.changed.rows).toEqual([]);
  });
});

describe('DAT-07 names and values that look like code', () => {
  it('quotes every name and keeps values as text', async () => {
    const name = '"; DROP TABLE x; --<img src=x onerror=alert(1)>';
    const header = `id,"${name.replaceAll('"', '""')}"`;
    const outcome = await diff(csv('l.csv', `${header}\n1,<script>alert(1)</script>\n`), csv('r.csv', `${header}\n1,"<b>x</b>"\n`), { keys: ['id'] });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.result.changed.columns).toEqual(['id', name]);
    expect(outcome.result.changed.before![0]![1]).toBe('<script>alert(1)</script>');
    const file = await exportDiff(engine, outcome.plan, 'csv');
    expect(file.ok && dec.decode(file.file.bytes)).toContain('<script>alert(1)</script>');
  });
});

describe('DAT-07 nested values (#146)', () => {
  const json = (name: string, text: string) => ({ name, bytes: enc.encode(text) });
  // What the page shows for each cell: ValueText calls cellText with the cell's type.
  const shown = (values: unknown[] | undefined, types: unknown[] | undefined) =>
    (values ?? []).map((v, i) => cellText(v, types?.[i] as Parameters<typeof cellText>[1]));

  it('shows numbers inside nested values as numbers, every digit, in the changed, removed and added rows', async () => {
    const outcome = await diff(
      json('l.json', '[{"id":1,"m":{"n":1,"s":"a"},"l":[1,9007199254740993]},{"id":2,"m":{"n":5,"s":"5"},"l":[]}]'),
      json('r.json', '[{"id":1,"m":{"n":2,"s":"a"},"l":[1,9007199254740995]},{"id":3,"m":{"n":7,"s":"7"},"l":[10000000000000000003]}]'),
      { keys: ['id'] },
    );
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
    const { changed, removed, added } = outcome.result;
    expect(changed.columns).toEqual(['id', 'm', 'l']);
    expect(shown(changed.before![0], changed.beforeTypes)).toEqual(['1', '{"n":1,"s":"a"}', '[1,9007199254740993]']);
    expect(shown(changed.rows[0], changed.types)).toEqual(['1', '{"n":2,"s":"a"}', '[1,9007199254740995]']);
    expect(shown(removed.rows[0], removed.types)).toEqual(['2', '{"n":5,"s":"5"}', '[]']);
    // The right file's l holds a number past 64 bits, so it is LIST<HUGEINT>: still every digit.
    expect(shown(added.rows[0], added.types)).toEqual(['3', '{"n":7,"s":"7"}', '[10000000000000000003]']);
  });

  it('writes each side by its own type when a nested column changes type', async () => {
    const outcome = await diff(json('l.json', '[{"id":1,"m":{"n":1}}]'), json('r.json', '[{"id":1,"m":{"n":"x2"}}]'), { keys: ['id'] });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
    const { changed } = outcome.result;
    // Compared as text: STRUCT(n BIGINT) against STRUCT(n VARCHAR).
    expect(outcome.result.summary.columns[0]!.comparison).toBe('text');
    expect(shown(changed.before![0], changed.beforeTypes)[1]).toBe('{"n":1}');
    expect(shown(changed.rows[0], changed.types)[1]).toBe('{"n":"x2"}');
  });

  it('keeps nested numbers as numbers in the JSON download, which DuckDB writes', async () => {
    const t = await load(json('l.json', '[{"id":1,"m":{"n":1}}]'), json('r.json', '[{"id":1,"m":{"n":2}}]'));
    const outcome = await runDiff(engine, t.left, t.right, { ...DEFAULT_OPTIONS, keys: ['id'] });
    if (!outcome.ok) throw new Error('diff failed');
    const file = await exportDiff(engine, outcome.plan, 'ndjson');
    expect(file.ok && dec.decode(file.file.bytes)).toContain('"m (left)":{"n":1},"m (right)":{"n":2}');
  });
});

describe('DAT-07 downloads', () => {
  it.each([['__dok_l', '__dok_r'], ['__DoK_R', '__DOK_L']])('preserves key columns %s and %s in CSV', async (a, b) => {
    const header = [a, b, 'v'].join(',') + '\n';
    const outcome = await diff(csv('l.csv', header + 'z,key,1\na,item,2\n'), csv('r.csv', header + 'z,key,3\n'), { keys: [a, b] });
    if (!outcome.ok) throw new Error('diff failed');
    const file = await exportDiff(engine, outcome.plan, 'csv');
    if (!file.ok) throw new Error('export failed');
    expect(dec.decode(file.file.bytes).trimEnd().split('\n')).toEqual([
      ['diff_status', a, b, 'changed_columns', 'v (left)', 'v (right)'].join(','),
      'changed,z,key,v,1,3',
      'removed,a,item,,2,',
    ]);
  });

  it('uses the left names once in the previews when the files differ in case', async () => {
    const r = await diffText('ID,Amount,Gone\n1,5,a\n2,5,b\n', 'New,amount,id\nn,6,1\nm,7,3\n', { keys: ['ID'] });
    expect([r.changed.columns, r.removed.columns, r.added.columns]).toEqual([['ID', 'Amount'], ['ID', 'Amount', 'Gone'], ['ID', 'New', 'amount']]);
    expect([r.removed.rows, r.added.rows]).toEqual([[['2', '5', 'b']], [['3', 'm', '7']]]);
    const bigint = parseDuckType('BIGINT');
    expect([r.changed.types, r.changed.beforeTypes]).toEqual([[bigint, bigint], [bigint, bigint]]);
  });

  it('shows removed and added rows in the order of their own file', async () => {
    const ids = (from: number) => Array.from({ length: 5_000 }, (_, i) => from + ((i * 7_919) % 5_000));
    const text = (list: number[]) => 'id\n' + list.join('\n') + '\n';
    const [left, right] = [ids(0), ids(10_000)];
    const r = await diffText(text(left), text(right));
    const shown = (rows: unknown[][]) => rows.map((row) => Number(row[0]));
    expect(shown(r.removed.rows)).toEqual(left.slice(0, 50));
    expect(shown(r.added.rows)).toEqual(right.slice(0, 50));
  });

  it('downloads columns only one file has, also when no value column is shared', async () => {
    const download = async (l: string, r: string) => {
      const file = await exportDiff(engine, (await diffText(l, r)).plan, 'csv');
      if (!file.ok) throw new Error('export failed');
      return dec.decode(file.file.bytes).trimEnd().split('\n');
    };
    expect(await download('id,v,old\n1,a,x\n', 'id,v,new\n1,b,y\n')).toEqual([
      'diff_status,id,changed_columns,v (left),v (right),old (left),new (right)',
      'changed,1,v,a,b,x,y',
    ]);
    expect(await download('id,old\n1,x\n2,z\n', 'id\n1\n')).toEqual(['diff_status,id,changed_columns,old (left)', 'removed,2,,z']);
  });

  it('bounds all three previews but counts and exports differences beyond both limits', async () => {
    const names = Array.from({ length: 40 }, (_, i) => 'v' + i);
    const input = (right: boolean) => {
      const rows = Array.from({ length: 61 }, (_, i) => {
        const id = right && i === 60 ? 61 : i;
        // The first record differs only in the last column. The key is last in the file.
        const values = names.map((_, j) => 100 + j + (right && (i > 0 || j === 39) ? 1 : 0));
        return [...values, id].join(',');
      });
      return csv(right ? 'right.csv' : 'left.csv', [[...names, 'id'].join(','), ...rows].join('\n') + '\n');
    };
    const outcome = await diff(input(false), input(true), { keys: ['id'] });
    if (!outcome.ok) throw new Error('diff failed');
    const { summary, changed, added, removed } = outcome.result;
    expect(summary).toMatchObject({ changed: 60, removed: 1, added: 1, unchanged: 0 });
    expect(summary.columns.at(-1)).toMatchObject({ name: 'v39', changed: 60 });
    for (const preview of [changed, removed, added]) {
      expect(preview.totalColumns).toBe(41);
      expect(preview.columns).toEqual(['id', ...names.slice(0, 31)]);
      expect(preview.types).toHaveLength(32);
      expect(preview.rows.every((r) => r.length === 32)).toBe(true);
    }
    expect(changed.rows).toHaveLength(50);
    expect(String(changed.rows[0]![0])).toBe('0');
    expect(changed.changed![0]!.some(Boolean)).toBe(false);
    expect(changed.before![1]).toHaveLength(32);
    for (const format of ['csv', 'json', 'ndjson', 'parquet'] as const) {
      const file = await exportDiff(engine, outcome.plan, format);
      if (!file.ok) throw new Error(JSON.stringify(file.diagnostics));
      expect(file.file.rows).toBe(62);
      const ref = await engine.registerFile('wide.' + format, file.file.bytes);
      const reader = format === 'csv' ? 'read_csv_auto' : format === 'parquet' ? 'read_parquet' : 'read_json_auto';
      const back = await engine.query(`SELECT * FROM ${reader}('${ref.path}') ORDER BY id`);
      expect(back.columns.map((c) => c.name)).toEqual([
        'diff_status', 'id', 'changed_columns', ...names.flatMap((n) => [n + ' (left)', n + ' (right)']),
      ]);
      expect(back.rows).toHaveLength(62);
      expect(back.rows[0]!.changed_columns).toBe('v39');
      expect(String(back.rows[59]!['v39 (right)'])).toBe('140');
      expect(back.rows[60]!.diff_status).toBe('removed');
      expect(back.rows[61]!.diff_status).toBe('added');
    }
  });

  it('writes every differing row as CSV, with exact values and both sides', async () => {
    const t = await load(SAMPLE_PAIR.left(), SAMPLE_PAIR.right());
    const outcome = await runDiff(engine, t.left, t.right, SAMPLE_OPTIONS);
    if (!outcome.ok) throw new Error('diff failed');
    const file = await exportDiff(engine, outcome.plan, 'csv');
    expect(file.ok).toBe(true);
    if (!file.ok) return;
    const lines = dec.decode(file.file.bytes).trimEnd().split('\n');
    // discount is DECIMAL(2,2), which DuckDB alone would write as ".05"; the download keeps the zero.
    expect(lines[0]).toBe(
      'diff_status,order_id,changed_columns,customer (left),customer (right),status (left),status (right),amount (left),amount (right),discount (left),discount (right),shipped_on (left),shipped_on (right),currency (right)',
    );
    expect(lines.slice(1)).toEqual([
      'changed,9007199254740994,"status, shipped_on",SYNTH_C002,SYNTH_C002,pending,shipped,89.90,89.90,,,,2026-11-06,USD',
      'removed,9007199254740996,,SYNTH_C004,,cancelled,,0.00,,,,,,',
      'changed,9007199254740997,amount,SYNTH_C005,SYNTH_C005,shipped,shipped,2210.45,2210.46,0.00,0.00,2026-11-04,2026-11-04,USD',
      'changed,9007199254740998,discount,SYNTH_C006,SYNTH_C006,pending,pending,77.00,77.00,,0.00,,,USD',
      'added,9007199254741001,,,SYNTH_C009,,pending,,42.00,,,,,USD',
      'added,9007199254741002,,,SYNTH_C010,,shipped,,99.99,,0.05,,2026-11-06,USD',
    ]);
    expect(file.file.rows).toBe(6);
  });

  it('writes JSON with exact numbers, and refuses NaN', async () => {
    const t = await load(SAMPLE_PAIR.left(), SAMPLE_PAIR.right());
    const outcome = await runDiff(engine, t.left, t.right, SAMPLE_OPTIONS);
    if (!outcome.ok) throw new Error('diff failed');
    const file = await exportDiff(engine, outcome.plan, 'json');
    expect(file.ok && dec.decode(file.file.bytes)).toContain('"order_id":9007199254740994');

    for (const t2 of open.splice(0)) await releaseTable(engine, t2);
    // CSV inference never reads "nan" as DOUBLE, so set it in the right table directly.
    const nan = await load(csv('l.csv', 'id,v\n1,1.5e0\n'), csv('r.csv', 'id,v\n1,2.5e0\n'));
    await engine.query(`UPDATE "__dok_rows_right" SET v = 'nan'::DOUBLE`);
    const nanDiff = await runDiff(engine, nan.left, nan.right, { ...DEFAULT_OPTIONS, keys: ['id'] });
    if (!nanDiff.ok) throw new Error('diff failed');
    const refused = await exportDiff(engine, nanDiff.plan, 'json');
    expect(!refused.ok && refused.diagnostics[0]!.code).toBe('JSON_NONFINITE');
    const kept = await exportDiff(engine, nanDiff.plan, 'csv');
    expect(kept.ok).toBe(true);
  });

  it('refuses a download over the row cap rather than cut it short', async () => {
    const t = await load(SAMPLE_PAIR.left(), SAMPLE_PAIR.right());
    const outcome = await runDiff(engine, t.left, t.right, SAMPLE_OPTIONS);
    if (!outcome.ok) throw new Error('diff failed');
    const file = await exportDiff(engine, outcome.plan, 'csv', { cap: 5 });
    expect(!file.ok && file.diagnostics[0]!.code).toBe('EXPORT_LIMIT');
  });

  it('keeps output names unique, as DuckDB compares them', () => {
    expect(uniqueNames(['a', 'A', 'a'])).toEqual(['a', 'A 2', 'a 3']);
    expect(uniqueNames(['diff_status', 'DIFF_STATUS', 'x (left)', 'x (left)', 'x (left) 2'])).toEqual([
      'diff_status',
      'DIFF_STATUS 2',
      'x (left)',
      'x (left) 2',
      'x (left) 2 2',
    ]);
  });

  it('builds a hash join, never a nested loop, for every NULL rule', async () => {
    const t = await load(SAMPLE_PAIR.left(), SAMPLE_PAIR.right());
    for (const nulls of ['equal', 'distinct'] as const) {
      const plan = planDiff(t.left, t.right, compareSchemas(t.left, t.right), { ...SAMPLE_OPTIONS, nulls, absTolerance: '0.01' });
      const explained = await engine.query(`EXPLAIN ${diffSelect(plan)}`, { maxRows: 100 });
      const text = JSON.stringify(explained.rows);
      expect(text, nulls).toContain('HASH_JOIN');
      expect(text, nulls).not.toMatch(/NESTED_LOOP|BLOCKWISE_NL|CROSS_PRODUCT/);
    }
  });
});

it('summarizes 1,500 columns within the engine memory limit and counts only matched differences', async () => {
  // The former aggregate FILTER per column ran out of memory even on 60 rows.
  // Include names used internally by the query, and a difference beyond the preview.
  const columns = Array.from({ length: 1499 }, (_, i) => 'd' + i);
  columns[1] = 'left_only';
  columns[2] = 'right_only';
  const input = (right: boolean) => {
    const rows = Array.from({ length: 60 }, (_, i) => {
      const id = right && i === 59 ? 60 : i;
      const values = columns.map((_, j) => i + j + (right && (i === 1 || (i === 0 && j === 1498)) ? 1 : 0));
      return [id, ...values].join(',');
    });
    return csv(right ? 'right.csv' : 'left.csv', [['id', ...columns].join(','), ...rows].join('\n') + '\n');
  };
  const outcome = await diff(input(false), input(true), { keys: ['id'] });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
  const { summary, changed } = outcome.result;
  expect(summary).toMatchObject({ leftRows: 60, rightRows: 60, removed: 1, added: 1, changed: 2, unchanged: 57 });
  expect(summary.columns).toHaveLength(1499);
  expect(summary.columns.slice(0, -1).every((c) => c.changed === 1)).toBe(true);
  expect(summary.columns.at(-1)).toMatchObject({ name: 'd1498', changed: 2 });
  expect(changed.rows.map((row) => String(row[0]))).toEqual(['0', '1']);
}, 30_000);

it('gives every query the cancel signal, a time limit and a row limit', async () => {
  const { left, right } = await load(csv('l.csv', 'id,v,w\n1,1,9007199254740993\n1,2,1\n,3,2\n'), csv('r.csv', 'id,v,w\n1,2,1.5e0\n2,2,1.5e0\n'));
  const seen: unknown[] = [];
  const spy = { query: (sql: string, options?: object) => { seen.push(options); return engine.query(sql, options); } } as unknown as QueryEngine;
  const { signal } = new AbortController();
  const nulls = 'distinct';
  const refused = await runDiff(spy, left, right, { ...DEFAULT_OPTIONS, keys: ['id'], nulls }, signal);
  const done = await runDiff(spy, left, right, { ...DEFAULT_OPTIONS, keys: ['id', 'v'], nulls }, signal);
  expect([refused.ok, done.ok]).toEqual([false, true]);
  await reconcileMeasure(spy, left, right, { measure: 'v', group: '' }, signal);
  expect(seen.length).toBeGreaterThan(10);
  for (const options of seen) expect(options).toEqual({ signal, timeoutMs: 300_000, maxRows: expect.any(Number) });
});

describe('DAT-07 combined size limit', () => {
  it('refuses a pair over the combined limit before reading', async () => {
    const outcome = await prepareSide(csv('small.csv', 'a\n1\n'), DIFF_COMBINED_LIMIT);
    expect(!outcome.ok && outcome.diagnostics[0]!.code).toBe('FILE_LIMIT');
    expect(!outcome.ok && outcome.diagnostics[0]!.message).toContain('The two files together hold');
  });

  it('refuses a Parquet side whose data uncompressed leaves no room, from its footer', async () => {
    const parquet = { name: 'orders.parquet', bytes: new Uint8Array(readFileSync(new URL('../DAT-03/fixtures/orders-zstd.parquet', import.meta.url))) };
    const outcome = await importSide(engine, 'right', parquet, DIFF_COMBINED_LIMIT - 10);
    expect(!outcome.ok && outcome.diagnostics).toEqual([
      { level: 'error', code: 'FILE_LIMIT', message: expect.stringContaining('The two files together hold more than 256 MiB of data') },
    ]);
    await expect(engine.query('SELECT * FROM "right"')).rejects.toThrow();
  });

  const refusal = (outcome: { ok: boolean; diagnostics?: unknown }) => (outcome.ok ? 'accepted' : outcome.diagnostics);
  const together = (size: string) => [{ level: 'error', code: 'FILE_LIMIT', message: expect.stringContaining(`The two files together hold ${size} of data`) }];

  it('accepts a pair exactly at the combined limit and refuses one byte more, before and after import', async () => {
    const small = csv('small.csv', 'id\n1\n');
    const room = DIFF_COMBINED_LIMIT - inputSize(small);
    expect(refusal(await prepareSide(small, room))).toBe('accepted');
    const exact = await importSide(engine, 'left', small, room);
    expect(refusal(exact)).toBe('accepted');
    if (exact.ok) open.push(exact.table);
    expect(refusal(await prepareSide(small, room + 1))).toEqual(together('256.0 MiB'));
    expect(refusal(await importSide(engine, 'right', small, room + 1))).toEqual(together('256.0 MiB'));
    await expect(engine.query('SELECT * FROM "right"')).rejects.toThrow();
  });

  it('passes on an import error that is not about size', async () => {
    expect(refusal(await importSide(engine, 'left', csv('empty.csv', ''), DIFF_COMBINED_LIMIT - 10))).toMatchObject([{ code: 'INVALID_FORMAT' }]);
  });

  it('stops reading a file when it is cancelled', async () => {
    await expect(prepareSide(csv('small.csv', 'id\n1\n'), 0, { signal: AbortSignal.abort() })).rejects.toThrow();
  });

  it('finds the delimiter itself, or uses the one it is given', async () => {
    const columns = async (text: string, options?: { delimiter: ';' }) => {
      const prepared = await prepareSide(csv('f.csv', text), 0, options);
      if (!prepared.ok) throw new Error('refused');
      const side = await importSide(engine, 'left', csv('f.csv', text), 0, { prepared: prepared.prepared });
      if (!side.ok) throw new Error('import failed');
      const names = side.table.columns.map((c) => c.name);
      await releaseTable(engine, side.table);
      return names;
    };
    expect(await columns('a;b\n1;2\n')).toEqual(['a', 'b']);
    expect(await columns('a;b,c\n1;2,3\n', { delimiter: ';' })).toEqual(['a', 'b,c']);
  });
});

describe('DAT-07 Limits box', () => {
  it('is quoted verbatim in spec.md', () => {
    const spec = readFileSync(new URL('./spec.md', import.meta.url), 'utf8');
    expect(DAT07_LIMITS.every((note) => note !== '')).toBe(true);
    for (const note of DAT07_LIMITS) expect(spec).toContain(note);
  });
});
