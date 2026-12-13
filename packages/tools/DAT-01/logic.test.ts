import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { importFile } from '@dataopskit/tool-dat-03/logic';
import { diagnosticShape, fixtureBytes, fixtureNames, oracle } from '../DAT-03/test-support.ts';
import { dat01Tool } from './tool.ts';
import {
  DICTIONARY_COLUMNS,
  dictionaryCsv,
  dictionaryMarkdown,
  dictionaryRows,
  dictionaryTypes,
  formatDouble,
  formatRational,
  formatSqrtRational,
  isqrt,
  parseDecimal,
  PROFILE_COLUMNS,
  profileRows,
  profileTable,
  profileTypes,
} from './logic.ts';
import { csvText, jsonText, markdownTable } from '@dataopskit/tool-dat-03/export';
import { displayType } from '@dataopskit/tool-dat-03/types';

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

const profile = (name: string, bytes: Uint8Array) => executeTool(dat01Tool, { name, bytes }, { delimiter: 'auto' }, { engine });
const csv = (text: string) => profile('edge.csv', enc.encode(text));

describe('DAT-01 oracles (packages/tools/DAT-01/expected)', () => {
  for (const fixture of fixtureNames()) {
    it(fixture, async () => {
      const result = await profile(fixture, fixtureBytes(fixture));
      const actual = { output: result.ok ? result.output : null, ...diagnosticShape(result.diagnostics) };
      expect(JSON.parse(JSON.stringify(actual))).toEqual(oracle(EXPECTED, fixture));
    });
  }

  it('covers every expected file', () => {
    expect(fixtureNames().length).toBe(12);
  });
});

describe('DAT-01 exact arithmetic', () => {
  it('rounds half to even at six digits and drops trailing zeros', () => {
    expect(formatRational(13n, 2n)).toBe('6.5');
    expect(formatRational(1n, 3n)).toBe('0.333333');
    expect(formatRational(2n, 3n)).toBe('0.666667');
    expect(formatRational(-2n, 3n)).toBe('-0.666667');
    expect(formatRational(5n, 10_000_000n)).toBe('0'); // 0.0000005 → even 0
    expect(formatRational(15n, 10_000_000n)).toBe('0.000002'); // 0.0000015 → even 2
    expect(formatRational(25n, 10_000_000n)).toBe('0.000002'); // 0.0000025 → even 2
    expect(formatRational(-1n, 10_000_000n)).toBe('0');
  });

  it('takes exact integer square roots and rounds them', () => {
    expect(isqrt(0n)).toBe(0n);
    expect(isqrt(15n)).toBe(3n);
    expect(isqrt(16n)).toBe(4n);
    const big = 2n ** 130n + 12345n;
    const r = isqrt(big);
    expect(r * r <= big && (r + 1n) * (r + 1n) > big).toBe(true);
    expect(formatSqrtRational(2n, 1n)).toBe('1.414214');
    expect(formatSqrtRational(72n, 1n)).toBe('8.485281');
    expect(formatSqrtRational(1n, 2n)).toBe('0.707107');
    expect(formatSqrtRational(0n, 1n)).toBe('0');
  });

  it('takes square roots of huge values quickly, where a float start would stall (#179)', () => {
    const isFloor = (n: bigint, r: bigint) => r * r <= n && (r + 1n) * (r + 1n) > n;
    const started = performance.now();
    // 2^62 squared-ish values: Math.sqrt(Number(n)) rounds below the true root.
    for (const n of [4611686018427387904n, 4611686018427387903n, 2n ** 124n - 1n, 2n ** 124n, 2n ** 124n + 1n]) {
      expect(isFloor(n, isqrt(n))).toBe(true);
    }
    // Past 1e308, Number(n) is Infinity and BigInt(Infinity) threw a RangeError.
    const past = 10n ** 400n + 7n;
    expect(isqrt(10n ** 400n)).toBe(10n ** 200n);
    expect(isFloor(past, isqrt(past))).toBe(true);
    const huge = 3n ** 5000n;
    expect(isFloor(huge, isqrt(huge))).toBe(true);
    for (let k = 1n; k < 200n; k += 1n) {
      const sq = (2n ** 63n + k) ** 2n;
      expect(isqrt(sq)).toBe(2n ** 63n + k);
      expect(isqrt(sq - 1n)).toBe(2n ** 63n + k - 1n);
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('parses decimals and formats doubles from their shortest form', () => {
    expect(parseDecimal('-12.50')).toEqual({ unscaled: -1250n, scale: 2 });
    expect(formatDouble(0.1 + 0.2)).toBe('0.3');
    expect(formatDouble(1e21)).toBe('1000000000000000000000');
    expect(formatDouble(1.5e-7)).toBe('0');
    expect(formatDouble(2.5e-6)).toBe('0.000002');
    expect(formatDouble(Number.NaN)).toBe('NaN');
  });
});

describe('DAT-01 edge cases', () => {
  it('keeps bigint statistics exact beyond 2^53', async () => {
    const result = await csv('n\n9223372036854775807\n9223372036854775806\n9223372036854775805\n');
    const n = result.ok ? result.output.columns.n : undefined;
    expect(n?.mean).toBe('9223372036854775806');
    expect(n?.median).toBe('9223372036854775806');
    expect(n?.stddev).toBe('1');
    expect(n?.max).toBe('9223372036854775807');
  });

  it('falls back to floating point only for a statistic whose exact sum overflows, and says so', async () => {
    const result = await csv('n\n9223372036854775807\n-9223372036854775808\n9223372036854775807\n-9223372036854775808\n9223372036854775807\n');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const n = result.output.columns.n!;
    expect(n.mean).toBe('1844674407370955161');
    expect(n.median).toBe('9223372036854775807');
    expect(Math.abs(Number(n.stddev) / (Math.sqrt(1.2) * 2 ** 63) - 1)).toBeLessThan(1e-12);
    expect(result.diagnostics.map((d) => d.code)).toEqual(['INEXACT_STATISTIC']);
  });

  it('averages a middle pair exactly and handles negative values', async () => {
    const result = await csv('n\n-3\n-4\n10\n2\n');
    const n = result.ok ? result.output.columns.n : undefined;
    expect(n?.median).toBe('-0.5');
    expect(n?.mean).toBe('1.25');
    expect(n?.min).toBe('-4');
  });

  it('counts empty text separately from NULL and includes it in distinct and top values', async () => {
    const result = await csv('a,b\n,1\n"",2\n"",3\nx,4\n');
    const a = result.ok ? result.output.columns.a : undefined;
    expect(a).toMatchObject({ missing: 1, empty: 2, distinct: 2, top: [['', 2], ['x', 1]], min: '', max: 'x' });
  });

  it('breaks top-value ties by first occurrence even when a column is named rowid', async () => {
    for (const header of ['rowid', 'ROWID']) {
      const result = await csv(`${header},value\n2,first\n1,second\n`);
      expect(result.ok && result.output.columns.value?.top, header).toEqual([
        ['first', 1],
        ['second', 1],
      ]);
      expect(result.ok && result.output.columns[header]?.top, header).toEqual([
        ['2', 1],
        ['1', 1],
      ]);
    }
  });

  it('keeps a column named __proto__ as an ordinary key', async () => {
    const result = await csv('__proto__,constructor\n1,2\n');
    const columns = result.ok ? result.output.columns : {};
    expect(Object.keys(columns)).toEqual(['__proto__', 'constructor']);
    expect(Object.getPrototypeOf(columns)).toBe(Object.prototype);
    expect(columns['__proto__']?.mean).toBe('1');
  });

  it('profiles DOUBLE columns with floating-point statistics', async () => {
    const imported = await importFile(engine, { name: 'd.json', bytes: enc.encode('[{"v":1.5},{"v":2.5},{"v":2}]') });
    if (!imported.ok) throw new Error('import failed');
    const { output } = await profileTable(engine, imported.table);
    expect(output.columns.v).toMatchObject({ mean: '2', median: '2', stddev: '0.5', min: '1.5', max: '2.5' });
  });

  // Issue #145: one NaN or Infinity, or a spread past DOUBLE's range, must not cost the whole profile.
  const withFloats = async (values: string[]) => {
    const lines = ['v,label', ...values.map((_, i) => `${i + 1}.5e0,row${i}`)];
    const imported = await importFile(engine, { name: 'f.csv', bytes: enc.encode(lines.join('\n')) });
    if (!imported.ok) throw new Error('import failed');
    // CSV reads "inf" as text: import DOUBLEs (scientific notation), then seed the values directly.
    for (const [i, v] of values.entries()) {
      await engine.query(`UPDATE "__dok_rows" SET v = '${v}'::DOUBLE WHERE label = 'row${i}'`);
    }
    return profileTable(engine, imported.table);
  };

  it.each([
    [['inf', '1', '2', '3'], 'Infinity'],
    [['-inf', '1', '2', '3'], '-Infinity'],
    [['nan', '1', '2', '3'], 'NaN'],
  ])('keeps the profile when a float column holds %j', async (values, odd) => {
    const { output, diagnostics } = await withFloats(values);
    expect(output.columns.v).toMatchObject({ missing: 0, mean: '2', median: '2', stddev: '1' });
    expect([output.columns.v!.min, output.columns.v!.max]).toContain(odd);
    expect(output.columns.label).toMatchObject({ distinct: 4, min: 'row0', max: 'row3' });
    expect(diagnostics.map((d) => d.code)).toEqual(['NON_FINITE_VALUES']);
    expect(diagnostics[0]!.message).toContain('"v" (1)');
  });

  it('keeps the profile when finite values overflow the standard deviation (1e200 and -1e200)', async () => {
    const { output, diagnostics } = await withFloats(['1e200', '-1e200']);
    expect(output.columns.v).toMatchObject({ mean: '0', median: '0' });
    expect(Number(output.columns.v!.stddev) / 1e200).toBeCloseTo(Math.SQRT2, 6);
    expect(output.columns.label).toMatchObject({ distinct: 2 });
    expect(diagnostics).toEqual([]);
  });

  it('switches to an approximate profile above 100,000 rows and says so', async () => {
    const lines = ['id,tag'];
    for (let i = 0; i < 100_001; i += 1) lines.push(`${i},t${i % 7}`);
    const result = await csv(`${lines.join('\n')}\n`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.approximate).toBe(true);
    expect(result.output.rows).toBe(100_001);
    expect(result.diagnostics.map((d) => d.code)).toEqual(['APPROXIMATE_PROFILE']);
    const id = result.output.columns.id!;
    expect(id.top).toBeNull();
    expect(id.median).toBeNull();
    expect(id.mean).toBe('50000');
    expect(id.missing).toBe(0);
    expect(id.distinct).toBeGreaterThan(90_000);
    expect(id.distinct).toBeLessThan(110_000);
    expect(result.output.columns.tag?.distinct).toBe(7);
  }, 60_000);

  it('profiles again after an engine restart drops the table', async () => {
    const imported = await importFile(engine, { name: 'r.csv', bytes: enc.encode('n\n1\n2\n') });
    if (!imported.ok) throw new Error('import failed');
    await engine.restart();
    const { output } = await profileTable(engine, imported.table);
    expect(output.columns.n?.mean).toBe('1.5');
  });
});

describe('profile downloads (issue #58)', () => {
  it('lays the profile out as one row per column, in schema order, with top values as objects', () => {
    const p = { missing: 1, empty: 0, distinct: 2, top: [['a', 3] as [unknown, number]], min: 'a', max: 'b', mean: null, median: null, stddev: null };
    const output = { rows: 4, columns: { b: { ...p, top: null, distinct: null }, a: p } };
    expect(profileRows(output, [{ name: 'a', type: 'VARCHAR' }, { name: 'b', type: 'BIGINT' }, { name: 'gone', type: 'X' }])).toEqual([
      ['a', 'VARCHAR', 1, 0, 2, [{ value: 'a', count: 3 }], 'a', 'b', null, null, null],
      ['b', 'BIGINT', 1, 0, null, null, 'a', 'b', null, null, null],
    ]);
    expect(PROFILE_COLUMNS).toHaveLength(11);
  });
});

describe('data dictionary export (#13)', () => {
  const base = { missing: 0, empty: 0, distinct: 0, top: [] as [unknown, number][], min: null, max: null, mean: null, median: null, stddev: null };

  it('lays out one row per column with the NULL share, samples and an empty description', () => {
    const output = {
      rows: 3,
      columns: {
        id: { ...base, distinct: 3, top: [[1, 1], [2, 1], [3, 1]] as [unknown, number][] },
        note: { ...base, missing: 1, distinct: 2, top: [['x', 1], ['', 1]] as [unknown, number][] },
        big: { ...base, missing: 2, distinct: null, top: null },
      },
    };
    const schema = [
      { name: 'id', type: 'BIGINT' },
      { name: 'note', type: 'VARCHAR' },
      { name: 'big', type: 'VARCHAR' },
      { name: 'gone', type: 'X' },
    ];
    expect(dictionaryRows(output, schema)).toEqual([
      ['id', 'BIGINT', '0', 3, [1, 2, 3], ''],
      ['note', 'VARCHAR', '33.33', 2, ['x', ''], ''],
      ['big', 'VARCHAR', '66.67', null, null, ''],
    ]);
    expect(DICTIONARY_COLUMNS).toEqual(['column', 'type', 'null_percent', 'distinct', 'sample_values', 'description']);
  });

  it('gives no NULL share for a table with no records', () => {
    expect(dictionaryRows({ rows: 0, columns: { a: base } }, [{ name: 'a', type: 'VARCHAR' }])).toEqual([['a', 'VARCHAR', null, 0, [], '']]);
  });

  it('writes the description as empty text in CSV and keeps NULL distinct from it', () => {
    const csv = dictionaryCsv([['a', 'VARCHAR', null, null, null, '']]);
    expect(csv).toBe('column,type,null_percent,distinct,sample_values,description\na,VARCHAR,,,,""\n');
  });

  it('escapes pipes, backticks and line breaks in Markdown and keeps every column', () => {
    const rows = Array.from({ length: 25 }, (_, i) => [`c${i}`, 'BIGINT', '0', 1, [i], '']);
    rows.push(['a|b `c`\nd', 'VARCHAR', '100', 0, [], '']);
    const md = dictionaryMarkdown(rows).trimEnd().split('\n');
    expect(md).toHaveLength(28);
    expect(md[0]).toBe('| column | type | null\\_percent | distinct | sample\\_values | description |');
    expect(md[27]).toBe('| a\\|b \\`c\\`<br>d | VARCHAR | 100 | 0 | [] |  |');
  });

  it('builds a dictionary from a profiled file, with an all-NULL column at 100%', async () => {
    const result = await csv('id,empty_col,name\n1,,a\n2,,b\n2,,\n');
    if (!result.ok) throw new Error('profile failed');
    const rows = dictionaryRows(result.output, [
      { name: 'id', type: 'BIGINT' },
      { name: 'empty_col', type: 'VARCHAR' },
      { name: 'name', type: 'VARCHAR' },
    ]);
    expect(rows).toEqual([
      ['id', 'BIGINT', '0', 2, ['2', '1'], ''], // BIGINT values stay exact base-10 text
      ['empty_col', 'VARCHAR', '100', 0, [], ''],
      ['name', 'VARCHAR', '33.33', 2, ['a', 'b'], ''],
    ]);
  });
});

describe('numbers inside nested values in the downloads (#146)', () => {
  it('writes them as numbers, every digit, and only text in quotes', async () => {
    const imported = await importFile(engine, {
      name: 'nested.json',
      bytes: enc.encode('[{"id":1,"m":{"n":1,"s":"1"},"l":[1,9007199254740993]},{"id":2,"m":{"n":1,"s":"1"},"l":[1,9007199254740993]}]'),
    });
    if (!imported.ok) throw new Error('import failed');
    const { columns } = imported.table;
    const { output } = await profileTable(engine, imported.table);
    const schema = columns.map((c) => ({ name: c.name, type: displayType(c.type) }));

    const profile = profileRows(output, schema);
    const types = profileTypes(output, columns);
    const json = JSON.parse(jsonText(PROFILE_COLUMNS, profile, false, types).replace('9007199254740993', '"BIG"')) as Array<Record<string, unknown>>;
    expect(json.map((r) => r.top_values)).toEqual([
      [{ value: 1, count: 1 }, { value: 2, count: 1 }], // a BIGINT column's top values are numbers too
      [{ value: { n: 1, s: '1' }, count: 2 }],
      [{ value: [1, 'BIG'], count: 2 }],
    ]);
    const csv = csvText(PROFILE_COLUMNS, profile, types);
    expect(csv).toContain('"[{""value"":{""n"":1,""s"":""1""},""count"":2}]"');
    expect(csv).toContain('"[{""value"":[1,9007199254740993],""count"":2}]"');

    const dictionary = dictionaryRows(output, schema);
    const samples = dictionaryTypes(output, columns);
    expect(dictionaryCsv(dictionary, samples)).toContain('"[{""n"":1,""s"":""1""}]"');
    expect(dictionaryMarkdown(dictionary, samples)).toContain('| [[1,9007199254740993]] |');
    expect(markdownTable(PROFILE_COLUMNS, profile, 5, types)).toContain('[{"value":{"n":1,"s":"1"},"count":2}]');
  });
});

describe('whole numbers past 64 bits, from JSON', () => {
  it('profiles them with exact statistics', async () => {
    const result = await profile('ids.json', enc.encode('[{"v":10000000000000000003},{"v":10000000000000000005},{"v":10000000000000000007}]'));
    expect(result.ok && result.output.columns.v).toMatchObject({
      distinct: 3,
      min: '10000000000000000003',
      max: '10000000000000000007',
      mean: '10000000000000000005',
      median: '10000000000000000005',
    });
    expect(result.diagnostics).toEqual([]);
  });

  it('keeps the import warning when a number was rounded', async () => {
    const result = await profile('lossy.json', enc.encode('[{"v":1234567890123456.78},{"v":1.5}]'));
    expect(result.diagnostics).toMatchObject([{ level: 'warning', code: 'PRECISION_LOSS' }]);
  });
});
