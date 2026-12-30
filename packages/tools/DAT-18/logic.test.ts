import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { executeTool, type QueryEngine } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { importFile, inputSize, releaseTable, rowsSql, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { joinCondition, keyTypeDiagnostics, pairColumns } from '@dataopskit/tool-dat-07/keys';
import { JOIN_CHECKER_PATH } from '@dataopskit/tool-dat-07/logic';
import { scalar } from '@dataopskit/tool-dat-03/types';
import { DAT18_LIMITS, dat18Tool, SAMPLE_OPTIONS, SAMPLE_PAIR, type JoinInput } from './tool.ts';
import {
  CARDINALITY_TEXT,
  cardinalityOf,
  checkJoin,
  checkOptions,
  combinedLimitDiagnostic,
  countsSql,
  DEFAULT_OPTIONS,
  extraLeftRows,
  growth,
  HYGIENE_LABELS,
  importSide,
  leftJoinSummary,
  JOIN_COMBINED_LIMIT,
  keysText,
  keyText,
  normalizeSql,
  planJoin,
  prepareSide,
  projectCounts,
  suggestKeyChoices,
  WORK_TABLES,
  type JoinOptions,
  type JoinReport,
  type KeyChoice,
} from './logic.ts';

const FIXTURES = new URL('./fixtures/', import.meta.url);
const fixture = (name: string) => ({ name, bytes: new Uint8Array(readFileSync(new URL(name, FIXTURES))) });
const enc = new TextEncoder();
const csv = (name: string, text: string) => ({ name, bytes: enc.encode(text) });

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

type File = { name: string; bytes: Uint8Array };

async function load(left: File, right: File) {
  const l = await importFile(engine, left, { relation: 'left' });
  const r = await importFile(engine, right, { relation: 'right' });
  if (!l.ok || !r.ok) throw new Error(`Fixture did not import: ${JSON.stringify(l.ok ? r : l)}`);
  open.push(l.table, r.table);
  return { left: l.table, right: r.table };
}

async function check(left: File, right: File, options: Partial<JoinOptions> & { keys: readonly KeyChoice[] }): Promise<JoinReport> {
  const t = await load(left, right);
  const outcome = await checkJoin(engine, t.left, t.right, { ...DEFAULT_OPTIONS, ...options });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome.diagnostics));
  return outcome.report;
}

/** The same join, actually run: COUNT(*) over each join type, on keys.ts's own condition. */
async function realCounts(left: File, right: File, options: JoinOptions) {
  const t = await load(left, right);
  const plan = planJoin(t.left, t.right, options);
  const on = joinCondition(plan.keys, options.nulls);
  const out: Record<string, bigint> = {};
  for (const [name, join] of [
    ['inner', 'INNER JOIN'],
    ['left', 'LEFT JOIN'],
    ['right', 'RIGHT JOIN'],
    ['full', 'FULL OUTER JOIN'],
  ] as const) {
    const r = await engine.query(`SELECT CAST(count(*) AS VARCHAR) AS n FROM ${rowsSql(t.left)} AS l ${join} ${rowsSql(t.right)} AS r ON ${on}`);
    out[name] = BigInt(String(r.rows[0]!.n));
  }
  while (open.length > 0) await releaseTable(engine, open.pop()!);
  return out;
}

const run = (input: JoinInput, options: JoinOptions = SAMPLE_OPTIONS) => executeTool(dat18Tool, input, options, { engine });
const one = (left: string, right = left): KeyChoice[] => [{ left, right }];
const same = (...names: string[]): KeyChoice[] => names.map((name) => ({ left: name, right: name }));

describe('DAT-18 sample (orders.csv joined to customers.csv)', () => {
  it('reports N:M, the exact counts, orphans, NULL keys, fan-out and hygiene', async () => {
    const result = await run({ left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const r = result.output;
    expect(r.cardinality).toBe('N:M');
    // C001 2×1 + C002 3×2 + C003 1×1 = 9; left orphans c003, "C004 ", C009, NULL; right C004, C005.
    expect(r.counts).toEqual({ inner: 9n, left: 13n, right: 11n, full: 15n });
    expect(r.sides.left).toMatchObject({ rows: 10, distinctKeys: 7, maxPerKey: 3, nullKeyRows: 1, orphanKeys: 4, orphanRows: 4 });
    expect(r.sides.right).toMatchObject({ rows: 6, distinctKeys: 5, maxPerKey: 2, nullKeyRows: 0, orphanKeys: 2, orphanRows: 2 });
    expect(r.sides.left.orphans.map((o) => keyText(o.key))).toEqual(['"c003"', '"C004 "', '"C009"', 'NULL']);
    expect(r.sides.right.duplicates).toMatchObject({ groups: 1, rows: 2 });
    expect(r).toMatchObject({ matchedKeys: 3, fanoutKeys: 2, manyToManyKeys: 1 });
    expect(r.fanout.map(extraLeftRows)).toEqual([3n, 0n]);
    expect(r.fanout).toEqual([
      { key: ['C002'], left: 3, right: 2, rows: 6n },
      { key: ['C001'], left: 2, right: 1, rows: 2n },
    ]);
    expect(r.hygiene.map((h) => [h.check, h.side, h.keys, h.rows])).toEqual([
      ['whitespace', 'left', 1, 1],
      ['whitespace', 'right', 1, 1],
      ['case', 'left', 1, 1],
    ]);
    expect(r.hygiene[0]!.examples).toEqual([{ key: ['C004 '], other: ['C004'] }]);
    expect(r.hygiene[2]!.examples).toEqual([{ key: ['c003'], other: ['C003'] }]);
    expect(result.diagnostics.map((d) => d.code)).toEqual(['NULL_KEYS']);
  });

  it('matches the real join on the sample, under both NULL rules', async () => {
    for (const nulls of ['distinct', 'equal'] as const) {
      const options = { ...SAMPLE_OPTIONS, nulls };
      const real = await realCounts(SAMPLE_PAIR.left(), SAMPLE_PAIR.right(), options);
      const report = await check(SAMPLE_PAIR.left(), SAMPLE_PAIR.right(), options);
      expect(report.counts, nulls).toEqual(real);
    }
  });

  it('suggests customer_id when no key is given', async () => {
    const result = await run({ left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() }, { ...SAMPLE_OPTIONS, keys: [] });
    expect(result.ok && result.output.options.keys).toEqual(one('customer_id'));
  });

  it('returns NO_KEY without explicit keys or shared column names', async () => {
    const result = await run(
      { left: csv('orders.csv', 'order_id\n1\n2\n'), right: csv('categories.csv', 'category_id\n1\n2\n') },
      DEFAULT_OPTIONS,
    );
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toEqual(['NO_KEY']);
  });

  it('drops its work tables and releases both files', async () => {
    await run({ left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() });
    for (const t of Object.values(WORK_TABLES)) await expect(engine.query(`SELECT * FROM ${t}`)).rejects.toThrow();
    await expect(engine.query('SELECT * FROM "left"')).rejects.toThrow();
  });

  it('returns READER_UNAVAILABLE without an engine', async () => {
    const result = await executeTool(dat18Tool, { left: SAMPLE_PAIR.left(), right: SAMPLE_PAIR.right() }, SAMPLE_OPTIONS);
    expect(result.diagnostics.map((d) => d.code)).toEqual(['READER_UNAVAILABLE']);
  });

  it('is where Data Diff sends repeated keys (DUPLICATE_KEYS)', () => {
    expect(JOIN_CHECKER_PATH).toBe(`/tools/${dat18Tool.slug}/`);
  });

  it('has a Limits box and is stable', () => {
    expect(dat18Tool.status).toBe('stable');
    expect(dat18Tool.limits.notes).toBe(DAT18_LIMITS);
    expect(DAT18_LIMITS.join(' ')).toContain('never run');
    expect(DAT18_LIMITS.join(' ')).toContain('the two together may hold up to 256 MiB');
  });
});

describe('projected counts match the real join on every fixture (#11)', () => {
  const cases: Array<[string, string, string, KeyChoice[]]> = [
    ['1:1', 'one_to_one_left.csv', 'one_to_one_right.csv', one('id')],
    ['1:N', 'one_to_many_left.csv', 'one_to_many_right.csv', one('customer_id')],
    ['N:M', 'many_to_many_left.csv', 'many_to_many_right.csv', one('k')],
    ['composite, different names', 'composite_left.csv', 'composite_right.csv', [{ left: 'region', right: 'area' }, { left: 'id', right: 'ref' }]],
    ['BIGINT vs DECIMAL', 'mixed_types_left.csv', 'mixed_types_right.csv', one('id')],
    ['number vs text', 'number_text_left.csv', 'number_text_right.csv', one('code')],
    ['header only', 'header_only.csv', 'one_to_one_right.csv', [{ left: 'account_id', right: 'id' }]],
  ];
  for (const [label, l, r, keys] of cases) {
    for (const nulls of ['distinct', 'equal'] as const) {
      it(`${label}, NULL ${nulls}`, async () => {
        const options = { keys, nulls };
        const real = await realCounts(fixture(l), fixture(r), options);
        const report = await check(fixture(l), fixture(r), options);
        expect(report.counts).toEqual(real);
        // Each side's records are its matched ones plus its unmatched ones.
        expect(report.counts.left - report.counts.inner).toBe(BigInt(report.sides.left.orphanRows));
        expect(report.counts.right - report.counts.inner).toBe(BigInt(report.sides.right.orphanRows));
      });
    }
  }

  it('names each fixture’s cardinality', async () => {
    const card = async (l: string, r: string, keys: KeyChoice[], nulls: JoinOptions['nulls'] = 'distinct') =>
      (await check(fixture(l), fixture(r), { keys, nulls })).cardinality;
    expect(await card('one_to_one_left.csv', 'one_to_one_right.csv', one('id'))).toBe('1:1');
    expect(await card('one_to_many_left.csv', 'one_to_many_right.csv', one('customer_id'))).toBe('1:N');
    expect(await card('one_to_many_right.csv', 'one_to_many_left.csv', one('customer_id'))).toBe('N:1');
    expect(await card('many_to_many_left.csv', 'many_to_many_right.csv', one('k'))).toBe('N:M');
  });
});

it('ranks extra LEFT JOIN rows before limiting repeated keys (#112)', async () => {
  const keys = Array.from({ length: 10 }, (_, i) => 'regular' + i);
  const left = keys.flatMap((k) => Array(20).fill(k)).concat('C002', 'C002', 'C002');
  const right = [...keys, 'C002', 'C002'];
  const file = (values: string[]) => csv('export.csv', ['id', ...values].join('\n'));
  const r = await check(file(left), file(right), { keys: one('id') });
  expect(r.sides.left.rows).toBe(203);
  expect(r.counts.left).toBe(206n);
  expect(r.fanoutKeys).toBe(11);
  expect(r.fanout).toHaveLength(10);
  expect(r.fanout[0]?.key).toEqual(['C002']);
  expect(r.fanout[1]?.key).toEqual(['regular0']);
});

describe('an N:M join too large to run', () => {
  it('counts 4.9 billion rows from 140 KB files without running the join', async () => {
    // 70,000 × 70,000 rows on account_id 1: run as a SELECT, the join would need tens of GB.
    const report = await check(fixture('fanout_nm_left.csv'), fixture('fanout_nm_right.csv'), { keys: one('account_id') });
    expect(report.cardinality).toBe('N:M');
    expect(report.counts).toEqual({ inner: 4_900_000_001n, left: 4_900_000_002n, right: 4_900_000_002n, full: 4_900_000_003n });
    expect(report.fanout[0]).toEqual({ key: ['1'], left: 70_000, right: 70_000, rows: 4_900_000_000n });
    expect(report.manyToManyKeys).toBe(1);
    expect(report.sides.left.orphans).toEqual([{ key: ['3'], count: 1 }]);
    expect(report.sides.right.orphans).toEqual([{ key: ['4'], count: 1 }]);
  }, 30_000);

  it('sums past 2^63 as HUGEINT, and BigInt keeps every digit', async () => {
    // Two keys each held 3e9 × 4e9 times: the product alone overflows BIGINT.
    await engine.query(
      `CREATE OR REPLACE TABLE ${WORK_TABLES.pairs} AS SELECT * FROM (VALUES (3000000000, 4000000000, NULL), (3000000000, 4000000000, NULL), (5, NULL, NULL), (NULL, 7, NULL)) AS t(ln, rn, unused)`,
    );
    try {
      const row = (await engine.query(countsSql())).rows[0]!;
      expect(row.inner_rows).toBe('24000000000000000000');
      const counts = projectCounts(BigInt(String(row.inner_rows)), BigInt(String(row.left_orphan_rows)), BigInt(String(row.right_orphan_rows)));
      expect(counts).toEqual({ inner: 24000000000000000000n, left: 24000000000000000005n, right: 24000000000000000007n, full: 24000000000000000012n });
      expect(counts.full.toLocaleString('en-US')).toBe('24,000,000,000,000,000,012');
    } finally {
      await engine.query(`DROP TABLE IF EXISTS ${WORK_TABLES.pairs}`);
    }
  });
});

describe('NULL keys', () => {
  it('never match under SQL =, and pair every NULL with every NULL under IS NOT DISTINCT FROM', async () => {
    const distinct = await check(fixture('many_to_many_left.csv'), fixture('many_to_many_right.csv'), { keys: one('k'), nulls: 'distinct' });
    // A: 2×3, B: 1×2 → 8. Left orphans: 2 NULL + 3 C; right: 1 NULL + 1 D.
    expect(distinct.counts).toEqual({ inner: 8n, left: 13n, right: 10n, full: 15n });
    expect(distinct.sides.left).toMatchObject({ nullKeyRows: 2, orphanRows: 5 });
    // NULL keys don't repeat under SQL =: only A and C repeat on the left.
    expect(distinct.sides.left.duplicates.groups).toBe(2);
    const equal = await check(fixture('many_to_many_left.csv'), fixture('many_to_many_right.csv'), { keys: one('k'), nulls: 'equal' });
    // Plus NULL: 2×1.
    expect(equal.counts).toEqual({ inner: 10n, left: 13n, right: 11n, full: 14n });
    expect(equal.sides.left.duplicates.groups).toBe(3);
    expect(equal.diagnostics.find((d) => d.code === 'NULL_KEYS')?.message).toContain('IS NOT DISTINCT FROM');
  });

  it('are noted with how many each file has, and only when there are some', async () => {
    const notes = async (l: string, r: string, nulls: JoinOptions['nulls']) => (await check(csv('l.csv', l), csv('r.csv', r), { keys: one('id'), nulls })).diagnostics;
    const note = (...parts: string[]) => [{ level: 'warning', code: 'NULL_KEYS', message: expect.stringMatching(new RegExp(parts.join('.*'))) }];
    expect(await notes('id,v\n1,a\n2,a\n', 'id,v\n1,a\n', 'distinct')).toEqual([]);
    expect(await notes('id,v\n,a\n1,a\n', 'id,v\n,b\n1,a\n', 'distinct')).toEqual(note('^1 left record and 1 right record', 'never matches'));
    expect(await notes('id,v\n,a\n,b\n1,a\n', 'id,v\n,b\n,c\n1,a\n', 'equal')).toEqual(note('^2 left records and 2 right records', 'IS NOT DISTINCT FROM'));
  });

  it('treats a composite key with any NULL part as a NULL key', async () => {
    const report = await check(fixture('composite_left.csv'), fixture('composite_right.csv'), {
      keys: [{ left: 'region', right: 'area' }, { left: 'id', right: 'ref' }],
    });
    // (EU,1) 1×1, (US,1) 2×2 = 5; (NULL,3) never matches.
    expect(report.counts.inner).toBe(5n);
    expect(report.sides.left.nullKeyRows).toBe(1);
    expect(report.sides.right.orphans.map((o) => keyText(o.key))).toEqual(['"US", "2"', 'NULL, "3"']);
  });
});

describe('key types and hygiene', () => {
  it('warns once when BIGINT meets DECIMAL, with the shared KEY_TYPE_MISMATCH', async () => {
    const report = await check(fixture('mixed_types_left.csv'), fixture('mixed_types_right.csv'), { keys: one('id') });
    expect(report.keys[0]).toMatchObject({ left: 'BIGINT', right: 'DECIMAL(3,2)' });
    expect(report.diagnostics.map((d) => d.code)).toEqual(['KEY_TYPE_MISMATCH']);
    expect(report.diagnostics[0]!.message).toContain('such as 1 and 1.00');
    // Matched as text: "1" and "1.00" differ.
    expect(report.counts.inner).toBe(0n);
  });

  it('flags a number against text, and the leading zeros and whitespace that keep keys apart', async () => {
    const report = await check(fixture('number_text_left.csv'), fixture('number_text_right.csv'), { keys: one('code') });
    expect(report.diagnostics[0]).toMatchObject({ code: 'KEY_TYPE_MISMATCH' });
    expect(report.diagnostics[0]!.message).toContain('a number against text');
    expect(report.counts.inner).toBe(1n);
    const found = Object.fromEntries(report.hygiene.map((h) => [`${h.check}/${h.side}`, h.examples]));
    expect(found['leading-zeros/left']).toEqual([{ key: ['42'], other: ['042'] }]);
    expect(found['leading-zeros/right']).toEqual([{ key: ['042'], other: ['42'] }]);
    expect(found['whitespace/left']).toEqual([{ key: ['1001'], other: ['1001 '] }]);
  });

  it('finds a near miss on a composite key, and matches its NULL part only when NULL matches NULL', async () => {
    const found = async (nulls: JoinOptions['nulls']) => {
      const report = await check(csv('l.csv', 'a,b\nEU,x\n,y\n'), csv('r.csv', 'a,b\nEU,x \n,y \n'), { keys: same('a', 'b'), nulls });
      return report.hygiene.filter((h) => h.side === 'left').map((h) => [h.check, h.keys, h.rows, h.examples]);
    };
    const eu = { key: ['EU', 'x'], other: ['EU', 'x '] };
    expect(await found('distinct')).toEqual([['whitespace', 1, 1, [eu]]]);
    expect(await found('equal')).toEqual([['whitespace', 2, 2, [eu, { key: [null, 'y'], other: [null, 'y '] }]]]);
  });

  it('matches two integer types exactly, with no warning', async () => {
    const t = await load(csv('l.csv', 'id\n1\n2\n'), csv('r.csv', 'id\n1\n9223372036854775807\n'));
    expect(t.left.columns[0]!.type).toEqual(scalar('BIGINT'));
    const outcome = await checkJoin(engine, t.left, t.right, { keys: one('id'), nulls: 'distinct' });
    expect(outcome.ok && outcome.report.diagnostics).toEqual([]);
    expect(outcome.ok && outcome.report.counts.inner).toBe(1n);
  });

  it('keeps leading zeros: a CSV column of zero-padded codes is read as text (guide.md)', async () => {
    const t = await load(csv('l.csv', 'code\n00042\n00043\n'), csv('r.csv', 'code\n42\n43\n'));
    expect(t.left.columns[0]!.type).toEqual(scalar('VARCHAR'));
    const outcome = await checkJoin(engine, t.left, t.right, { keys: one('code'), nulls: 'distinct' });
    expect(outcome.ok && outcome.report.hygiene.map((h) => `${h.check}/${h.side}/${h.keys}`)).toEqual(['leading-zeros/left/2', 'leading-zeros/right/2']);
  });

  it('normalizes loosely in SQL', async () => {
    const r = await engine.query(
      `SELECT ${normalizeSql('whitespace', "'\t a b \n'")} AS w, ${normalizeSql('case', "'AbC'")} AS c, ${normalizeSql('leading-zeros', "'007'")} AS z, ${normalizeSql('leading-zeros', "'000'")} AS z0, ${normalizeSql('leading-zeros', "'0.5'")} AS zd`,
    );
    expect(r.rows[0]).toEqual({ w: 'a b', c: 'abc', z: '7', z0: '0', zd: '0.5' });
  });

  it('keyTypeDiagnostics stays quiet for keys of one type', () => {
    const same = pairColumns({ name: 'id', type: scalar('VARCHAR') }, { name: 'id', type: scalar('VARCHAR') });
    const ints = pairColumns({ name: 'id', type: scalar('INTEGER') }, { name: 'id', type: scalar('BIGINT') });
    const dates = pairColumns({ name: 'd', type: scalar('DATE') }, { name: 'ts', type: scalar('TIMESTAMP') });
    expect(keyTypeDiagnostics([same, ints])).toEqual([]);
    expect(keyTypeDiagnostics([dates])[0]!.message).toMatch(/^The key "d" = "ts" is DATE on the left and TIMESTAMP on the right\./);
  });
});

describe('decimals between -1 and 1', () => {
  // DuckDB writes DECIMAL(2,2) 0.25 as ".25" when it casts it to text.
  it('joins DECIMAL(2,2) keys to DECIMAL(3,2) keys holding the same number, with no type note', async () => {
    const report = await check(csv('l.csv', 'rate,label\n0.25,a\n0.50,b\n'), csv('r.csv', 'rate,name\n0.25,x\n1.50,y\n'), { keys: one('rate') });
    expect(report.keys[0]).toMatchObject({ left: 'DECIMAL(2,2)', right: 'DECIMAL(3,2)' });
    expect(report.counts.inner).toBe(1n);
    expect(report.matchedKeys).toBe(1);
    expect(report.diagnostics).toEqual([]);
    expect(report.sides.left.orphans).toEqual([{ key: ['0.50'], count: 1 }]);
    expect(report.sides.right.orphans).toEqual([{ key: ['1.50'], count: 1 }]);
  });

  it('still warns, and does not match, when the scales differ', async () => {
    const report = await check(csv('l.csv', 'rate\n0.50\n0.25\n'), csv('r.csv', 'rate\n0.5\n1.5\n'), { keys: one('rate') });
    expect(report.keys[0]).toMatchObject({ left: 'DECIMAL(2,2)', right: 'DECIMAL(2,1)' });
    expect(report.counts.inner).toBe(0n);
    expect(report.diagnostics.map((d) => d.code)).toEqual(['KEY_TYPE_MISMATCH']);
    expect(report.sides.left.orphans.map((o) => o.key)).toEqual([['0.50'], ['0.25']]);
  });

  it('writes stored DECIMAL(2,2) keys with their zero in orphans, fan-out and repeats', async () => {
    const report = await check(csv('l.csv', 'rate\n0.50\n0.50\n-0.05\n'), csv('r.csv', 'rate\n0.50\n0.75\n'), { keys: one('rate') });
    expect(report.keys[0]).toMatchObject({ left: 'DECIMAL(2,2)', right: 'DECIMAL(2,2)' });
    expect(report.fanout.map((f) => f.key)).toEqual([['0.50']]);
    expect(report.sides.left.orphans.map((o) => o.key)).toEqual([['-0.05']]);
    expect(report.sides.right.orphans.map((o) => o.key)).toEqual([['0.75']]);
    expect(report.sides.left.duplicates.examples.map((e) => e.key)).toEqual([['0.50']]);
  });

  it('finds a decimal key that only whitespace keeps from text', async () => {
    const report = await check(csv('l.csv', 'k\n0.50\n0.25\n'), csv('r.csv', 'k\n" 0.50"\n0.25\nx\n'), { keys: one('k') });
    expect(report.counts.inner).toBe(1n);
    const found = Object.fromEntries(report.hygiene.map((h) => [`${h.check}/${h.side}`, h.examples]));
    expect(found['whitespace/left']).toEqual([{ key: ['0.50'], other: [' 0.50'] }]);
  });
});

describe('options and limits', () => {
  const cols = (...names: string[]) => ({ columns: names.map((name) => ({ name, type: scalar('VARCHAR'), required: false })) });

  it('refuses no key, a missing column and a key chosen twice', async () => {
    const t = await load(SAMPLE_PAIR.left(), SAMPLE_PAIR.right());
    expect(checkOptions(t.left, t.right, DEFAULT_OPTIONS).map((d) => d.code)).toEqual(['NO_KEY']);
    expect(checkOptions(t.left, t.right, { ...DEFAULT_OPTIONS, keys: [{ left: 'order_id', right: 'nope' }] }).map((d) => d.message)).toEqual([
      'The right file has no column "nope".',
    ]);
    expect(checkOptions(t.left, t.right, { ...DEFAULT_OPTIONS, keys: [...one('customer_id'), ...one('customer_id')] }).map((d) => d.code)).toEqual(['NO_KEY']);
    const outcome = await checkJoin(engine, t.left, t.right, { ...DEFAULT_OPTIONS, keys: one('missing', 'customer_id') });
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.diagnostics.map((d) => d.code)).toEqual(['KEY_MISSING']);
  });

  it('accepts eight keys, and says what is wrong with the ones it refuses', () => {
    const names = Array.from({ length: 9 }, (_, i) => `c${i}`);
    const table = cols(...names);
    const problems = (keys: KeyChoice[], nulls = 'equal') => checkOptions(table, table, { keys, nulls: nulls as 'equal' });
    const problem = (code: string, part: string) => ({ level: 'error', code, message: expect.stringContaining(part) });
    expect(problems(same(...names.slice(0, 8)))).toEqual([]);
    expect(problems(same(...names))).toEqual([problem('NO_KEY', 'at most 8')]);
    expect(problems([])).toEqual([problem('NO_KEY', 'at least one')]);
    expect(problems(same('c0', 'c0'))).toEqual([problem('NO_KEY', '"c0" = "c0" is chosen twice')]);
    expect(problems(same('z'))).toEqual([problem('KEY_MISSING', 'left file has no column "z"'), problem('KEY_MISSING', 'right file has no column "z"')]);
    expect(problems(same('c0'), 'x')).toEqual([problem('BAD_OPTION', 'NULL keys')]);
  });

  it('suggests only shared names and prefers identifiers', () => {
    expect(suggestKeyChoices(cols('name', 'customer_id'), cols('name', 'customer_id'))).toEqual(one('customer_id'));
    expect(suggestKeyChoices(cols('name', 'customer_id'), cols('CUSTOMER_ID', 'x'))).toEqual([{ left: 'customer_id', right: 'CUSTOMER_ID' }]);
    expect(suggestKeyChoices(cols('a', 'b'), cols('c'))).toEqual([]);
    expect(suggestKeyChoices(cols('a', 'b'), cols('b'))).toEqual([{ left: 'b', right: 'b' }]);
    expect(suggestKeyChoices(cols(), cols('c'))).toEqual([]);
  });

  it('refuses a pair over the combined limit before reading it', async () => {
    const big = csv('big.csv', 'id\n1\n');
    const outcome = await prepareSide(big, JOIN_COMBINED_LIMIT);
    expect(outcome.ok).toBe(false);
    expect(!outcome.ok && outcome.diagnostics[0]!.code).toBe('FILE_LIMIT');
    expect(combinedLimitDiagnostic(null).message).toContain('Join Checker reads up to 256 MiB');
  });

  const refusal = (outcome: { ok: boolean; diagnostics?: unknown }) => (outcome.ok ? 'accepted' : outcome.diagnostics);
  const together = (size: string) => [{ level: 'error', code: 'FILE_LIMIT', message: expect.stringContaining(`The two files together hold ${size} of data`) }];

  it('accepts a pair exactly at the combined limit and refuses one byte more, before and after import', async () => {
    const small = csv('small.csv', 'id\n1\n');
    const room = JOIN_COMBINED_LIMIT - inputSize(small);
    expect(refusal(await prepareSide(small, room))).toBe('accepted');
    const exact = await importSide(engine, 'left', small, room);
    expect(refusal(exact)).toBe('accepted');
    if (exact.ok) open.push(exact.table);
    expect(refusal(await prepareSide(small, room + 1))).toEqual(together('256.0 MiB'));
    expect(refusal(await importSide(engine, 'right', small, room + 1))).toEqual(together('256.0 MiB'));
    await expect(engine.query('SELECT * FROM "right"')).rejects.toThrow();
  });

  it('refuses Parquet from its footer when its data leaves no room, and passes on other import errors', async () => {
    const { bytes } = await engine.exportQuery("SELECT range AS id, repeat('x', 100) AS v FROM range(1000)", 'parquet');
    expect(refusal(await importSide(engine, 'left', { name: 'o.parquet', bytes }, JOIN_COMBINED_LIMIT - 10))).toEqual(together('more than 256 MiB'));
    expect(refusal(await importSide(engine, 'left', csv('empty.csv', ''), JOIN_COMBINED_LIMIT - 10))).toMatchObject([{ code: 'INVALID_FORMAT' }]);
  });

  it('stops reading a file when it is cancelled', async () => {
    await expect(prepareSide(csv('small.csv', 'id\n1\n'), 0, { signal: AbortSignal.abort() })).rejects.toThrow();
  });

  it('gives every query of a check the cancel signal, a time limit and a row limit', async () => {
    const t = await load(csv('l.csv', 'id\n1\n1\nx \n'), csv('r.csv', 'id\n1\nx\n'));
    const seen: Array<[string, unknown]> = [];
    const spy = { query: (sql: string, options?: object) => { seen.push([sql, options]); return engine.query(sql, options); } } as unknown as QueryEngine;
    const { signal } = new AbortController();
    const outcome = await checkJoin(spy, t.left, t.right, { keys: one('id'), nulls: 'distinct' }, signal);
    expect(outcome.ok && outcome.report.hygiene).not.toEqual([]);
    // The clean-up runs even after a cancel, so it takes no signal.
    const checked = seen.filter(([sql]) => !sql.startsWith('DROP'));
    expect(checked.length).toBeGreaterThan(10);
    for (const [sql, options] of checked) expect(options, sql).toEqual({ signal, timeoutMs: 300_000, maxRows: expect.any(Number) });
  });

  it('refuses an empty file with DAT-03’s diagnostic, naming the side', async () => {
    const result = await run({ left: csv('empty.csv', ''), right: SAMPLE_PAIR.right() });
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0]!.message).toMatch(/^Left file: /);
  });

  it('keeps exact LEFT JOIN counts alongside small, large and zero changes', () => {
    expect(leftJoinSummary(0n, 0)).toBe('LEFT JOIN returns 0 rows because the left file is empty.');
    expect(leftJoinSummary(1n, 1)).toBe('LEFT JOIN keeps all 1 row. No key adds extra rows.');
    expect(leftJoinSummary(2n, 1)).toBe('LEFT JOIN turns 1 left record into 2 rows (+1 extra row, 2× the original count).');
    expect(leftJoinSummary(4n, 3)).toContain('+33.3%');
    expect(leftJoinSummary(13n, 10)).toContain('+3 extra rows, +30%');
    expect(leftJoinSummary(10000003n, 10000000)).toContain('less than 0.1%');
    expect(leftJoinSummary(1001n, 1000)).toContain('+1 extra row, +0.1%');
    expect(leftJoinSummary(20n, 10)).toContain('2×');
    expect(leftJoinSummary(25n, 10)).toContain('2.5×');
    expect(leftJoinSummary(4900000002n, 70002)).toContain('69,998×');
    expect(leftJoinSummary(24000000000000000005n, 10)).toContain('23,999,999,999,999,999,995 extra rows');
  });

  it('describes cardinality and growth', () => {
    expect([cardinalityOf(false, false), cardinalityOf(false, true), cardinalityOf(true, false), cardinalityOf(true, true)]).toEqual(['1:1', '1:N', 'N:1', 'N:M']);
    for (const [cardinality, left, right] of [['1:1', 'one', 'one'], ['1:N', 'one', 'many'], ['N:1', 'many', 'one'], ['N:M', 'many', 'many']] as const) {
      expect(CARDINALITY_TEXT[cardinality]).toMatch(new RegExp(`^${left} to ${right}: `));
    }
    expect(HYGIENE_LABELS).toEqual({ whitespace: 'Leading or trailing whitespace', case: 'Case-only difference', 'leading-zeros': 'Leading zeros' });
    expect(keysText([pairColumns({ name: 'a', type: scalar('DATE') }, { name: 'a', type: scalar('DATE') }), pairColumns({ name: 'b', type: scalar('DATE') }, { name: 'c', type: scalar('DATE') })])).toBe('"a", "b" = "c"');
    expect(growth(11n, 10, 'left')).toBe('+1 row vs 10 left records');
    expect(growth(0n, 1, 'right')).toBe('−1 row vs 1 right record');
    expect(growth(13n, 10, 'left')).toBe('+3 rows vs 10 left records');
    expect(growth(10n, 10, 'left')).toBe('same as the 10 left records');
    expect(growth(9n, 10, 'left')).toBe('−1 row vs 10 left records');
  });
});

describe('JSON keys with more digits than a double keeps', () => {
  const json = (name: string, values: string) => ({ name, bytes: enc.encode(values) });

  it('does not match two different whole numbers past 64 bits', async () => {
    const report = await check(json('l.json', '[{"k":10000000000000000003},{"k":7}]'), json('r.json', '[{"k":10000000000000000002},{"k":7}]'), { keys: one('k') });
    expect(report.counts).toEqual({ inner: 1n, left: 2n, right: 2n, full: 3n });
    expect(report.sides.left.orphans).toEqual([{ key: ['10000000000000000003'], count: 1 }]);
    expect(report.sides.right.orphans).toEqual([{ key: ['10000000000000000002'], count: 1 }]);
    expect(report.diagnostics).toEqual([]);
  });

  it('matches them exactly with a file whose keys all fit 64 bits', async () => {
    const report = await check(json('l.json', '[{"k":10000000000000000003},{"k":7}]'), json('r.json', '[{"k":5},{"k":7}]'), { keys: one('k') });
    expect(report.counts).toMatchObject({ inner: 1n, full: 3n });
    expect(report.diagnostics).toEqual([]);
  });

  it('carries the warning for the side whose keys were rounded', async () => {
    const t = await load(json('l.json', '[{"k":9007199254740993},{"k":1.25}]'), json('r.json', '[{"k":9007199254740992},{"k":1.25}]'));
    expect(t.left.diagnostics).toMatchObject([{ level: 'warning', code: 'PRECISION_LOSS' }]);
    expect(t.right.diagnostics).toEqual([]);
  });

  // The guide's "Long numeric keys in JSON can be rounded" describes these three cases.
  it('matches different keys once both sides round them to the same number', async () => {
    const report = await check(json('l.json', '[{"k":9007199254740993},{"k":1.25}]'), json('r.json', '[{"k":9007199254740992},{"k":1.5}]'), { keys: one('k') });
    expect(report.counts).toEqual({ inner: 1n, left: 2n, right: 2n, full: 3n });
  });

  it('misses an equal key when only one side rounds it', async () => {
    const report = await check(json('l.json', '[{"k":9007199254740993},{"k":1.25}]'), json('r.json', '[{"k":9007199254740993},{"k":7}]'), { keys: one('k') });
    expect(report.counts.inner).toBe(0n);
    expect(report.diagnostics.map((d) => d.code)).toEqual(['KEY_TYPE_MISMATCH']);
  });

  it('keeps every digit of keys written in quotes', async () => {
    const report = await check(json('l.json', '[{"k":"9007199254740993"},{"k":"1.25"}]'), json('r.json', '[{"k":"9007199254740992"},{"k":"1.5"}]'), { keys: one('k') });
    expect(report.counts.inner).toBe(0n);
    expect(report.sides.left.orphans.map((o) => o.key)).toContainEqual(['9007199254740993']);
  });
});
