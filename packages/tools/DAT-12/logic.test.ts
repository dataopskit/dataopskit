import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// `yaml` is already in the lockfile (through @astrojs/check); tests only use it to parse the output
// as YAML 1.2 and YAML 1.1, so no dependency is added.
import { parse as parseYaml } from 'yaml';
import { executeTool } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { SAMPLE_FILES } from '@dataopskit/tool-dat-03';
import { importFile } from '@dataopskit/tool-dat-03/logic';
import type { ColumnProfile } from '@dataopskit/tool-dat-01/logic';
import { defaultTableName } from '@dataopskit/tool-sql-07/logic';
import { fixtureBytes } from '../DAT-03/test-support.ts';
import { dat12Tool, type RuleOptions } from './tool.ts';
import {
  collectRuleFacts,
  emitRules,
  FORMATS,
  inferRules,
  jsonString,
  nameProblem,
  plainDecimal,
  ruleName,
  sodaIdent,
  splitQualifiedName,
  yamlString,
  yamlText,
  type Format,
  type Rule,
  type RuleColumn,
  type RuleFacts,
} from './logic.ts';

let engine: NodeDuckDBEngine;
const enc = new TextEncoder();

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
}, 60_000);

afterAll(async () => {
  await engine.close();
});

const OPTIONS: RuleOptions = { delimiter: 'auto', format: 'dbt', name: 'orders', dbtSyntax: 'arguments', maxAcceptedValues: 10 };

async function factsOf(name: string, bytes: Uint8Array): Promise<RuleFacts> {
  const imported = await importFile(engine, { name, bytes });
  if (!imported.ok) throw new Error(JSON.stringify(imported.diagnostics));
  return (await collectRuleFacts(engine, imported.table)).facts;
}

const summary = (rules: readonly Rule[]) => rules.map((r) => `${r.kind}:${r.column}${r.defaultOn ? '' : ' (off)'}`);
const yaml12 = (text: string) => parseYaml(text, { version: '1.2' }) as unknown;
const yaml11 = (text: string) => parseYaml(text, { version: '1.1' }) as unknown;

function profile(p: Partial<ColumnProfile>): ColumnProfile {
  return { missing: 0, empty: 0, distinct: 0, top: [], min: null, max: null, mean: null, median: null, stddev: null, ...p };
}
function col(name: string, kind: RuleColumn['kind'], p: Partial<ColumnProfile>, values: string[] | null = null): RuleColumn {
  return { name, kind, type: kind, profile: profile(p), values };
}

describe('DAT-12 with the synthetic sample', () => {
  it('suggests conservative rules for the sample orders', async () => {
    const facts = await factsOf('orders.csv', SAMPLE_FILES.csv().bytes);
    const { rules, skipped } = inferRules(facts, { maxAcceptedValues: 10 });
    expect(summary(rules)).toEqual([
      'not_null:order_id',
      'unique:order_id',
      'range:order_id (off)',
      'not_null:customer',
      'accepted_values:customer',
      'not_null:region',
      'accepted_values:region',
      'not_null:amount',
      'range:amount (off)',
      'range:quantity (off)',
      'not_null:ordered_at',
      'unique:ordered_at',
    ]);
    expect(rules.find((r) => r.kind === 'accepted_values' && r.column === 'region')!.values).toEqual(['AMER', 'APAC', 'EMEA']);
    // Exact beyond 2^53.
    expect(rules.find((r) => r.kind === 'range' && r.column === 'order_id')).toMatchObject({ min: '9007199254740993', max: '9007199254740998' });
    expect(rules.every((r) => r.reason.length > 0)).toBe(true);
    // CSV decimals are DECIMAL now (#55): an exact range, trailing zeros kept.
    expect(rules.find((r) => r.kind === 'range' && r.column === 'amount')).toMatchObject({ min: '15.00', max: '2450.00' });
    // ordered_at is TIMESTAMPTZ: date and time ranges are outside this release.
    expect(skipped).toEqual([
      { column: 'ordered_at', message: 'Date and time ranges are outside this release: literal syntax differs by warehouse.' },
    ]);
  });

  it('runs through the tool contract and writes every format deterministically', async () => {
    for (const format of FORMATS) {
      const first = await executeTool(dat12Tool, SAMPLE_FILES.csv(), { ...OPTIONS, format }, { engine });
      const second = await executeTool(dat12Tool, SAMPLE_FILES.csv(), { ...OPTIONS, format }, { engine });
      expect(first.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(second.output.text).toBe(first.output.text);
      const ext = format === 'great_expectations' ? 'json' : 'yml';
      await expect(first.output.text).toMatchFileSnapshot(`./expected/orders.${format}.${ext}`);
    }
  });

  it('refuses a blank name', async () => {
    const r = await executeTool(dat12Tool, SAMPLE_FILES.csv(), { ...OPTIONS, name: '  ' }, { engine });
    expect(r.ok).toBe(false);
    expect(r.diagnostics.map((d) => d.code)).toEqual(['INVALID_NAME']);
  });
});

describe('DAT-12 inference edge cases', () => {
  it('suggests nothing for an empty table and nothing for all-NULL columns', async () => {
    const empty = await factsOf('h.csv', enc.encode('a,b\n'));
    expect(inferRules(empty, { maxAcceptedValues: 10 }).rules).toEqual([]);
    expect(inferRules(empty, { maxAcceptedValues: 10 }).skipped[0]!.message).toMatch(/no records/);

    const nulls = await factsOf('n.csv', enc.encode('id,blank\n1,\n2,\n'));
    const { rules, skipped } = inferRules(nulls, { maxAcceptedValues: 10 });
    expect(summary(rules)).toEqual(['not_null:id', 'unique:id', 'range:id (off)']);
    expect(skipped).toEqual([{ column: 'blank', message: 'Every record is NULL, so no rule is suggested.' }]);
  });

  it('collects facts for every column of a file with 600 columns', async () => {
    const row = (r: number) => Array.from({ length: 600 }, (_, c) => (c % 2 ? c + r : r % 2 ? 'open' : 'closed')).join(',');
    const bytes = enc.encode(`${Array.from({ length: 600 }, (_, c) => `c${c}`).join(',')}\n${[0, 1, 2, 3].map(row).join('\n')}\n`);
    const imported = await importFile(engine, { name: 'wide.csv', bytes });
    if (!imported.ok) throw new Error('import failed');
    const { facts } = await collectRuleFacts(engine, imported.table);
    expect(facts.columns).toHaveLength(600);
    expect(facts.columns[598]).toMatchObject({ name: 'c598', kind: 'text', values: ['closed', 'open'] });
    expect(facts.columns[599]).toMatchObject({ name: 'c599', kind: 'integer', values: null, profile: { distinct: 4, min: '599', max: '602' } });
  }, 60_000);

  it('needs two records for unique, and repetition for accepted values', async () => {
    const one = await factsOf('one.csv', enc.encode('code\nA\n'));
    expect(summary(inferRules(one, { maxAcceptedValues: 10 }).rules)).toEqual(['not_null:code']);
    const allDifferent = await factsOf('d.csv', enc.encode('code\nA\nB\nC\n'));
    expect(summary(inferRules(allDifferent, { maxAcceptedValues: 10 }).rules)).toEqual(['not_null:code', 'unique:code']);
  });

  it('separates low- and high-cardinality text by the limit', async () => {
    const lines = ['code'];
    for (let i = 0; i < 24; i += 1) lines.push(`V${String(i % 12).padStart(2, '0')}`);
    const facts = await factsOf('c.csv', enc.encode(`${lines.join('\n')}\n`));
    const high = inferRules(facts, { maxAcceptedValues: 10 });
    expect(summary(high.rules)).toEqual(['not_null:code']);
    expect(high.skipped).toEqual([{ column: 'code', message: '12 distinct values, more than the accepted-values limit of 10.' }]);
    const low = inferRules(facts, { maxAcceptedValues: 12 });
    expect(low.rules.find((r) => r.kind === 'accepted_values')!.values).toHaveLength(12);
    // The limit is clamped to 2–50.
    expect(inferRules(facts, { maxAcceptedValues: 500 }).rules.some((r) => r.kind === 'accepted_values')).toBe(true);
  });

  it('keeps NULL out of accepted values, keeps empty text in, and notes empty text on not_null', async () => {
    const facts = await factsOf('e.csv', enc.encode('s,t\nx,""\ny,a\nx,\n,a\n'));
    const { rules } = inferRules(facts, { maxAcceptedValues: 10 });
    expect(summary(rules)).toEqual(['accepted_values:s', 'accepted_values:t']);
    expect(rules[0]!.values).toEqual(['x', 'y']);
    expect(rules[1]!.values).toEqual(['', 'a']);
    const withEmpty = await factsOf('e2.csv', enc.encode('t\n""\na\na\n'));
    expect(inferRules(withEmpty, { maxAcceptedValues: 10 }).rules[0]!.reason).toBe('No NULL in any of the 3 records. 1 value is empty text, which is not NULL.');
  });

  it('skips accepted values that contain a single quote', () => {
    const facts: RuleFacts = { rows: 4, approximate: false, columns: [col('s', 'text', { distinct: 2 }, ["it's", 'ok'])] };
    const { rules, skipped } = inferRules(facts, { maxAcceptedValues: 10 });
    expect(summary(rules)).toEqual(['not_null:s']);
    expect(skipped[0]!.message).toMatch(/single quote/);
  });

  it('suggests only not_null and exact ranges from an approximate profile', () => {
    const facts: RuleFacts = {
      rows: 200_000,
      approximate: true,
      columns: [col('id', 'integer', { distinct: 200_000, min: '1', max: '200000' }), col('s', 'text', { distinct: 3 })],
    };
    const { rules, skipped } = inferRules(facts, { maxAcceptedValues: 10 });
    expect(summary(rules)).toEqual(['not_null:id', 'range:id (off)', 'not_null:s']);
    expect(skipped.map((s) => s.column)).toEqual(['id', 's']);
  });

  it('handles nested, float, decimal and date columns from Parquet and JSON', async () => {
    const parquet = await factsOf('o.parquet', fixtureBytes('orders-snappy.parquet'));
    const { rules, skipped } = inferRules(parquet, { maxAcceptedValues: 10 });
    expect(rules.find((r) => r.kind === 'range' && r.column === 'amount')).toMatchObject({ min: '0.50', max: '12.50' });
    expect(summary(rules)).toEqual(['range:id (off)', 'range:amount (off)']);
    const nested = await factsOf('n.json', enc.encode('[{"m":{"a":1},"l":[1]},{"m":{"a":2},"l":[]}]'));
    expect(summary(inferRules(nested, { maxAcceptedValues: 10 }).rules)).toEqual(['not_null:m', 'not_null:l']);
    expect(skipped.some((s) => /Date and time/.test(s.message))).toBe(true);

    const floats: RuleFacts = { rows: 2, approximate: false, columns: [col('f', 'float', { distinct: 2, min: '1.5e-7', max: 'Infinity' })] };
    expect(inferRules(floats, { maxAcceptedValues: 10 }).skipped[0]!.message).toMatch(/not a finite number/);
  });
});

describe('DAT-12 escaping', () => {
  it('quotes YAML reserved words, numbers and special characters', () => {
    for (const plain of ['order_id', 'Region', '_x', 'yes_no']) expect(yamlString(plain)).toBe(plain);
    for (const word of ['yes', 'No', 'TRUE', 'off', 'On', 'null', 'NULL', 'y', 'N', '~']) expect(yamlString(word)).toBe(`"${word}"`);
    expect(yamlString('123')).toBe('"123"');
    expect(yamlString('1e3')).toBe('"1e3"');
    expect(yamlString('')).toBe('""');
    expect(yamlString('a: b # c')).toBe('"a: b # c"');
    expect(yamlString('- x')).toBe('"- x"');
    expect(yamlString('say "hi"\\')).toBe('"say \\"hi\\"\\\\"');
    expect(yamlString('two\nlines')).toBe('"two\\nlines"');
    expect(yamlString('a\u2028b\u0085c')).toBe('"a\\u2028b\\u0085c"');
    expect(yamlString('é')).toBe('"é"');
  });

  it('round-trips every awkward string through YAML 1.1, YAML 1.2 and JSON', () => {
    const awkward = ['yes', 'no', 'on', 'Off', 'null', '~', 'true', '0x1F', '1_000', '.inf', '012', '- a', '? a', ': a', '[a]', '{a}', 'a, b', '#a', 'a #b', 'a: b', '&a', '*a', '!a', '|', '>', "'q'", '"q"', '%a', '@a', '`a', ' lead', 'trail ', 'tab\there', 'line\nbreak', 'cr\rhere', 'nel\u0085', 'ls\u2028', 'ps\u2029', '\u0000', 'é😀', 'select', 'Order ID'];
    for (const s of awkward) {
      const doc = `k: ${yamlString(s)}\n`;
      expect((yaml12(doc) as { k: unknown }).k, s).toBe(s);
      expect((yaml11(doc) as { k: unknown }).k, s).toBe(s);
      expect(JSON.parse(jsonString(s))).toBe(s);
    }
    for (const s of ['missing_count(id) = 0', 'missing_count("a: b") = 0', 'min(x) >= -1', '- x', 'yes', 'a #b', 'tab\t']) {
      expect((yaml12(`- ${yamlText(s)}\n`) as unknown[])[0], s).toBe(s);
      expect((yaml11(`- ${yamlText(s)}\n`) as unknown[])[0], s).toBe(s);
    }
    expect(yamlText('missing_count(id) = 0')).toBe('missing_count(id) = 0');
  });

  it('escapes DEL and the C1 controls (U+007F to U+009F), which YAML does not allow raw', () => {
    for (let code = 0x7f; code <= 0x9f; code++) {
      const s = `a${String.fromCharCode(code)}b`;
      const hex = code.toString(16).padStart(4, '0');
      expect(yamlString(s)).toBe(`"a\\u${hex}b"`);
      expect(yamlText(`missing_count(${s}) = 0`)).toContain(`\\u${hex}`);
      expect(jsonString(s)).toBe(`"a\\u${hex}b"`);
      const doc = `k: ${yamlString(s)}\n`;
      expect((yaml12(doc) as { k: unknown }).k).toBe(s);
      expect((yaml11(doc) as { k: unknown }).k).toBe(s);
      expect(JSON.parse(jsonString(s))).toBe(s);
    }
    // The emitted files never hold a raw C1 character.
    const rules: Rule[] = [{ id: 'accepted_values:0', kind: 'accepted_values', column: 'st\u0090', values: ['a\u007f', 'b\u009f'], reason: 'r', defaultOn: true }];
    for (const format of FORMATS) expect(emitRules(format, rules, { name: 'orders', dbtSyntax: 'arguments' })).not.toMatch(/[\u007f-\u009f]/);
  });

  it('splits schema-qualified dataset names at dots outside double quotes', () => {
    expect(splitQualifiedName('orders')).toEqual({ prefix: [], table: 'orders' });
    expect(splitQualifiedName('analytics.orders')).toEqual({ prefix: ['analytics'], table: 'orders' });
    expect(splitQualifiedName('wh.analytics.orders')).toEqual({ prefix: ['wh', 'analytics'], table: 'orders' });
    expect(splitQualifiedName('"My.Schema"."Order ""x"""')).toEqual({ prefix: ['My.Schema'], table: 'Order "x"' });
    for (const odd of ['orders.', '.orders', 'a..b', '"a.b']) expect(splitQualifiedName(odd)).toEqual({ prefix: [], table: odd });
  });

  it('quotes SodaCL identifiers that are not lowercase snake_case', () => {
    expect(sodaIdent('order_id')).toBe('order_id');
    expect(sodaIdent('Order ID')).toBe('"Order ID"');
    expect(sodaIdent('a"b')).toBe('"a""b"');
    expect(sodaIdent('1st')).toBe('"1st"');
  });

  it('writes plain decimals with no exponent', () => {
    expect(plainDecimal('12.50')).toBe('12.50');
    expect(plainDecimal('-3')).toBe('-3');
    expect(plainDecimal('1.5e-7')).toBe('0.00000015');
    expect(plainDecimal('-2.5E+3')).toBe('-2500');
    expect(plainDecimal('1e21')).toBe('1000000000000000000000');
    expect(plainDecimal('9007199254740993')).toBe('9007199254740993');
    expect(plainDecimal('NaN')).toBeNull();
    expect(plainDecimal('-Infinity')).toBeNull();
  });

  it('rejects blank names and control characters', () => {
    expect(nameProblem('orders')).toBeNull();
    expect(nameProblem('')).not.toBeNull();
    expect(nameProblem('a\nb')).not.toBeNull();
    expect(nameProblem('a\u0085b')).not.toBeNull();
    expect(nameProblem('a b')).not.toBeNull();
  });
});

describe('DAT-12 default name', () => {
  it('starts from the file name, as Schema to DDL does', () => {
    expect(ruleName('orders.csv')).toBe('orders');
    expect(ruleName('2026 monthly.sales.csv')).toBe('_2026_monthly_sales');
    expect(ruleName('exports/orders.parquet')).toBe('orders');
    for (const file of ['orders.csv', 'Orders 2026-12.json', '顧客.csv', 'a.b.c.parquet']) expect(ruleName(file)).toBe(defaultTableName(file));
  });

  it('is always a usable name that reads back intact in every format', () => {
    for (const file of ['', '.csv', '---.csv', '顧客.csv', ' .csv', 'a\nb.csv', 'a\u0085b.csv', 'yes.csv', 'null.json', '1e3.csv', '_1.csv', 'analytics.orders.csv', `${'a'.repeat(300)}.csv`]) {
      const name = ruleName(file);
      expect(nameProblem(name), file).toBeNull();
      const emit = (format: Format) => emitRules(format, [], { name, dbtSyntax: 'arguments' });
      for (const parse of [yaml11, yaml12]) {
        expect(parse(emit('dbt')), file).toMatchObject({ models: [{ name }] });
        expect(Object.keys(parse(emit('sodacl')) as object), file).toEqual([`checks for ${sodaIdent(name)}`]);
      }
      expect((JSON.parse(emit('great_expectations')) as { name: string }).name, file).toBe(`${name}_suite`);
    }
    // No usable characters at all: the same fallback as Schema to DDL.
    for (const file of ['.csv', '---.csv', '顧客.csv']) expect(ruleName(file)).toBe('input');
  });

  it('keeps a typed name for the file it was typed for, even a blank one, and not for another', () => {
    const custom = { fileName: 'orders.csv', name: 'stg_orders' };
    expect(ruleName('orders.csv', custom)).toBe('stg_orders');
    expect(ruleName('customers.csv', custom)).toBe('customers');
    expect(ruleName('orders.csv', { fileName: 'orders.csv', name: '' })).toBe('');
  });

  it('is what run uses when no name is given', async () => {
    const { name: _, ...unnamed } = OPTIONS;
    const input = { ...SAMPLE_FILES.csv(), name: 'customer list.csv' };
    const r = await executeTool(dat12Tool, input, unnamed, { engine });
    expect(r.ok && r.output.text).toContain('  - name: customer_list\n');
    const named = await executeTool(dat12Tool, input, { ...OPTIONS, name: 'stg_customers' }, { engine });
    expect(named.ok && named.output.text).toContain('  - name: stg_customers\n');
  });
});

describe('DAT-12 emitters', () => {
  const awkward: Rule[] = [
    { id: 'not_null:0', kind: 'not_null', column: 'yes', reason: 'r', defaultOn: true },
    { id: 'unique:1', kind: 'unique', column: 'Order "ID"', reason: 'r', defaultOn: true },
    { id: 'accepted_values:2', kind: 'accepted_values', column: 'status', values: ['', 'no', 'a: b', 'line\nbreak', '123'], reason: 'r', defaultOn: true },
    { id: 'range:3', kind: 'range', column: 'n', min: '-9007199254740993', max: '0.000001', reason: 'r', defaultOn: false },
  ];
  const emit = (format: Format, name = 'my model', dbtSyntax: 'arguments' | 'data_tests' | 'tests' = 'arguments') => emitRules(format, awkward, { name, dbtSyntax });

  it('dbt: valid YAML in each syntax, with names, values and bounds intact', () => {
    for (const syntax of ['arguments', 'data_tests', 'tests'] as const) {
      const text = emit('dbt', 'yes', syntax);
      for (const doc of [yaml12(text), yaml11(text)] as Array<{ version: number; models: Array<{ name: string; columns: Array<Record<string, unknown>> }> }>) {
        expect(doc.version).toBe(2);
        expect(doc.models[0]!.name).toBe('yes');
        const columns = doc.models[0]!.columns;
        expect(columns.map((c) => c.name)).toEqual(['yes', 'Order "ID"', 'status', 'n']);
        expect(columns.map((c) => c.quote ?? false)).toEqual([false, true, false, false]);
        const key = syntax === 'tests' ? 'tests' : 'data_tests';
        expect(columns[0]![key]).toEqual(['not_null']);
        const accepted = (columns[2]![key] as Array<Record<string, Record<string, unknown>>>)[0]!.accepted_values!;
        const args = syntax === 'arguments' ? (accepted.arguments as Record<string, unknown>) : accepted;
        expect(args.values).toEqual(['', 'no', 'a: b', 'line\nbreak', '123']);
      }
    }
    const text = emit('dbt');
    expect(text).toContain('          - dbt_utils.accepted_range:\n              arguments:\n                min_value: -9007199254740993\n                max_value: 0.000001\n');
    expect(text).toContain('dbt-utils package');
    expect(emit('dbt', 'x', 'data_tests')).toContain('          - dbt_utils.accepted_range:\n              min_value: -9007199254740993\n');
  });

  it('SodaCL: valid YAML with quoted identifiers', () => {
    const text = emit('sodacl');
    const doc = yaml12(text) as Record<string, unknown[]>;
    expect(yaml11(text)).toEqual(doc);
    expect(Object.keys(doc)).toEqual(['checks for "my model"']);
    expect(doc['checks for "my model"']).toEqual([
      'missing_count(yes) = 0',
      'duplicate_count("Order ""ID""") = 0',
      { 'invalid_count(status) = 0': { 'valid values': ['', 'no', 'a: b', 'line\nbreak', '123'] } },
      'min(n) >= -9007199254740993',
      'max(n) <= 0.000001',
    ]);
  });

  it('SodaCL: a schema-qualified name becomes the bare table and a note on the schema', () => {
    const text = emit('sodacl', 'analytics.orders');
    const doc = yaml12(text) as Record<string, unknown[]>;
    expect(Object.keys(doc)).toEqual(['checks for orders']);
    expect(text).toContain('# SodaCL names the table only: point the data source at schema analytics (schema: in its configuration).\nchecks for orders:\n');
    const three = emit('sodacl', 'wh.Sales."Order Lines"');
    expect(Object.keys(yaml12(three) as object)).toEqual(['checks for "Order Lines"']);
    expect(three).toContain('schema Sales, database wh ');
    expect(emit('sodacl', 'orders')).not.toContain('SodaCL names the table only');
  });

  it('Great Expectations: valid JSON with exact numbers', () => {
    const text = emit('great_expectations', 'orders');
    const suite = JSON.parse(text) as { name: string; expectations: Array<{ type: string; kwargs: Record<string, unknown> }> };
    expect(suite.name).toBe('orders_suite');
    expect(suite.expectations.map((e) => e.type)).toEqual([
      'expect_column_values_to_not_be_null',
      'expect_column_values_to_be_unique',
      'expect_column_values_to_be_in_set',
      'expect_column_values_to_be_between',
    ]);
    expect(suite.expectations[1]!.kwargs.column).toBe('Order "ID"');
    expect(suite.expectations[2]!.kwargs.value_set).toEqual(['', 'no', 'a: b', 'line\nbreak', '123']);
    // The digits are written as is, beyond what a double holds.
    expect(text).toContain('"min_value": -9007199254740993');
  });

  it('writes a valid empty document when no rule is chosen', () => {
    for (const format of FORMATS) {
      const text = emitRules(format, [], { name: 'orders', dbtSyntax: 'arguments' });
      if (format === 'great_expectations') expect(JSON.parse(text).expectations).toEqual([]);
      else expect(() => yaml12(text)).not.toThrow();
    }
    expect(yaml12(emitRules('dbt', [], { name: 'orders', dbtSyntax: 'arguments' }))).toMatchObject({ models: [{ name: 'orders', columns: [] }] });
  });
});

describe('DAT-12 with whole numbers past 64 bits, from JSON', () => {
  it('suggests an exact range and keeps the column unique', async () => {
    const facts = await factsOf('ids.json', enc.encode('[{"v":10000000000000000003},{"v":10000000000000000004}]'));
    const { rules } = inferRules(facts, { maxAcceptedValues: 10 });
    expect(rules.find((r) => r.kind === 'range')).toMatchObject({ min: '10000000000000000003', max: '10000000000000000004' });
    expect(rules.some((r) => r.kind === 'unique' && r.column === 'v')).toBe(true);
  });
});
