import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { flatten, type Options } from './logic.ts';
import { dat05Tool } from './tool.ts';

const fixture = (name: string) => readFileSync(new URL('./fixtures/' + name, import.meta.url), 'utf8');
const defaults = dat05Tool.sample.options;
function table(text: string, options: Partial<Options> = {}) {
  const result = flatten(text, { ...defaults, ...options });
  if (!result.ok) throw Error(result.diagnostics[0]?.message);
  return result.output;
}

describe('DAT-05', () => {
  it('flattens the sample in one step and reports its size (#149)', () => {
    const { text } = dat05Tool.sample.input;
    const result = table(text);
    expect([result.count, result.headers.length, result.preview.length]).toEqual([3, 3, 3]);
    expect(result.csv).toBe('order,buyer.name,items.sku\r\n101,Ana,A\r\n101,Ana,B\r\n102,Ben,C\r\n');
    expect(table(text, { arrays: 'index' }).headers).toContain('items.0.sku');
    expect(table(text, { arrays: 'keep' }).count).toBe(2);
  });

  it('adds alternatives, multiplies siblings and clears missing cells', () => {
    const text = '{"a":[{"v":[1,2]},{"w":3}],"b":[4,5]}';
    expect(table(text).count).toBe(6);
    expect(table(text).csv).toBe('a.v,a.w,b\r\n1,,4\r\n1,,5\r\n2,,4\r\n2,,5\r\n,3,4\r\n,3,5\r\n');
  });

  it('preserves types, containers, exact numbers and string escapes', () => {
    expect(table(fixture('mixed.json')).preview.map(([v]) => v?.kind)).toEqual(['number','string','boolean','string','null','string']);
    expect(table(fixture('empty.json')).csv).toContain('{},[]');
    expect(table(fixture('deep.json'), { depth: 2 }).preview[0]?.[0]?.text).toBe('{"c":{"d":{"e":9007199254740993}}}');
    expect(table('{"id":9007199254740993,"d":1.00,"e":1e400}').csv).toContain('9007199254740993,1.00,1e400');
    expect(table(JSON.stringify({ 'a,b': 'x"2\ny' })).csv).toBe('"a,b"\r\n"x""2\ny"\r\n');
  });

  it('handles collisions and unsafe object property names without overwriting', () => {
    const text = fixture('collision.json');
    expect(table(text).headers).toEqual(['a.b','a.b_2','a.b_2_2']);
    expect(table(text, { collisions: 'first' }).headers).toEqual(['a.b','a.b_2']);
    expect(table(text, { separator: '/' }).headers).toContain('a/b');
    expect(table(text, { separator: '_' }).headers).toContain('a_b');
    expect(flatten(text, { ...defaults, collisions: 'error' }).ok).toBe(false);
    expect(table('{"__proto__":2,"constructor":3}').csv).toContain('2,3');
  });

  it('does not multiply rows for discarded paths, including whole nested branches', () => {
    const first = { collisions: 'first' } as const;
    const input = '{"a.b":1,"a":{"b":[1,2,3]}}';
    expect(table(input, first).count).toBe(1);
    expect(table(input, first).csv).toBe('a.b\r\n1\r\n');
    expect(table(input).count).toBe(3);
    const nested = '{"a.b.c":1,"a":[{"b":{"c":[1,2]}},{"b":{"c":3}}],"keep":[4,5]}';
    expect(table(nested, first).csv).toBe('a.b.c,keep\r\n1,4\r\n1,5\r\n');
    expect(table('[{"a.b":1},{"a":{"b":[2,3]}},{"a":{"b":[4]}}]', first).count).toBe(3);
  });

  it('reports the document error unless a complete first record suggests NDJSON', () => {
    const broken = '{\n  "a": 1,\n  "b": 2\n  "c": 3\n}';
    expect(() => table(broken)).toThrow(/^Invalid JSON( at line 4, column 3)?\.$/);
    expect(() => table('\n{"a":1}\n\n{"b":}')).toThrow(/NDJSON.*line 4/);
  });

  it('keeps names that are whole numbers where the document has them', () => {
    expect(table('[{"name":"x","2025":1,"2024":2}]').csv).toBe('name,2025,2024\r\nx,1,2\r\n');
    expect(table('{"a":{"b":1,"10":2,"9":3}}', { depth: 1 }).csv).toBe('a\r\n"{""b"":1,""10"":2,""9"":3}"\r\n');
    const clash = '{"1.2":"first","1":{"2":"second"}}';
    expect(table(clash, { collisions: 'first' }).csv).toBe('1.2\r\nfirst\r\n');
    expect(table(clash).csv).toBe('1.2,1.2_2\r\nfirst,second\r\n');
  });

  it('warns about repeated names, with the path and line, and keeps the last value', () => {
    const warn = (text: string) => flatten(text, defaults).diagnostics;
    expect(table('{"id":1,"id":2}').csv).toBe('id\r\n2\r\n');
    expect(warn('{"id":1,"id":2}')).toEqual([
      { level: 'warning', code: 'REPEATED_NAME', message: '1 name is repeated in the same object: id (line 1). Only the last value of a repeated name is kept.' },
    ]);
    expect(warn('[{"a":1},\n{"x":{"a":1,\n"\\u0061":2}}]')[0]!.message).toContain(': [1].x.a (line 3). Only');
    // In NDJSON the line is the record's own, blank lines counted.
    expect(warn('{"a":1}\n\n{"b":1,"b":2,"c":1,"c":2}\n{"d d":1,"d d":2,"e":1,"e":2}')[0]!.message).toBe(
      '4 names are repeated in the same object: b (line 3), c (line 3), ["d d"] (line 4) and 1 more. Only the last value of a repeated name is kept.',
    );
    expect(warn('[{"a":1},{"a":{"a":2}}]')).toEqual([]);
    expect(warn(dat05Tool.sample.input.text)).toEqual([]);
  });

  it('keeps its limits on tokens and nesting, over all NDJSON lines together', () => {
    // The two brackets are tokens too.
    const numbers = (n: number) => '[' + Array(n).fill('1').join(',') + ']';
    expect(() => table(numbers(299_998), { arrays: 'keep', depth: 1 })).toThrow(/50,000 rows/);
    expect(() => table(numbers(299_999), { arrays: 'keep', depth: 1 })).toThrow('Input exceeds 300,000 JSON tokens.');
    const line = numbers(99_998);
    expect(table([line, line, line].join('\n'), { arrays: 'keep', depth: 1 }).count).toBe(3);
    expect(() => table([line, line, line, '1'].join('\n'), { arrays: 'keep' })).toThrow('Input exceeds 300,000 JSON tokens.');
    expect(table('['.repeat(128) + ']'.repeat(128), { depth: 1 }).count).toBe(1);
    expect(() => table('['.repeat(129) + ']'.repeat(129), { depth: 1 })).toThrow('Input exceeds 128 levels of nesting.');
  });

  it('quotes empty single-column fields so records survive CSV readers', () => {
    expect(table('[null,"",1]').csv).toBe('value\r\n""\r\n""\r\n1\r\n');
  });

  it('unions NDJSON columns and distinguishes missing cells', () => {
    const result = table(fixture('events.ndjson'));
    expect(result.csv).toBe('id,a,b\r\n1,x,\r\n2,,false\r\n');
    expect(result.preview[0]?.[2]).toBeNull();
    expect(table('[1,2,3]').count).toBe(3);
  });

  it('rejects bad input and excessive expansion before allocating rows', () => {
    for (const input of [fixture('bad.json'), '', '[]', '[1,]', 'true\nbad', '['.repeat(129) + ']'.repeat(129)]) {
      expect(flatten(input, defaults).ok).toBe(false);
    }
    const items = Array(250).fill(0);
    expect(() => table(JSON.stringify({ a: items, b: items }))).toThrow(
      '62,500 rows × 2 columns exceeds 50,000 rows or 500,000 cells. Keep arrays as JSON, index them into columns or lower the maximum depth.',
    );
    expect(() => table(JSON.stringify({ items }), { arrays: 'index' })).toThrow(/200 columns/);
    expect(() => table(JSON.stringify({ a: items, b: 'x'.repeat(40000) }))).toThrow(/8 MiB/);
    expect(table(JSON.stringify(items)).preview).toHaveLength(25);
  });

  it('treats an array index and a numeric object name as distinct paths under Index into columns', () => {
    const mixed = '[{"a":["x"]},{"a":{"0":"y"}}]';
    const suffixed = table(mixed, { arrays: 'index' });
    expect(suffixed.headers).toEqual(['a.0', 'a.0_2']);
    expect(suffixed.collisions).toBe(1);
    expect(suffixed.csv).toBe('a.0,a.0_2\r\nx,\r\n,y\r\n');

    const keptFirst = table(mixed, { arrays: 'index', collisions: 'first' });
    expect(keptFirst.headers).toEqual(['a.0']);
    expect(keptFirst.collisions).toBe(1);
    expect(keptFirst.csv).toBe('a.0\r\nx\r\n""\r\n');

    const errored = flatten(mixed, { ...defaults, arrays: 'index', collisions: 'error' });
    expect(errored.ok).toBe(false);
    if (!errored.ok) expect(errored.diagnostics[0]?.message).toContain('Two paths produce “a.0”');

    // Top-level and deeper nesting behave the same way.
    const top = '[["x"],{"0":"y"}]';
    expect(table(top, { arrays: 'index' }).headers).toEqual(['0', '0_2']);
    expect(flatten(top, { ...defaults, arrays: 'index', collisions: 'error' }).ok).toBe(false);

    const deep = '[{"a":{"b":[["x"]]}},{"a":{"b":[{"0":"y"}]}}]';
    expect(table(deep, { arrays: 'index', depth: 5 }).headers).toEqual(['a.b.0.0', 'a.b.0.0_2']);
    expect(table(deep, { arrays: 'index', depth: 5, separator: '_' }).headers).toEqual(['a_b_0_0', 'a_b_0_0_2']);
    expect(flatten(deep, { ...defaults, arrays: 'index', depth: 5, collisions: 'error' }).ok).toBe(false);

    // Non-mixed data and the other array modes stay unchanged.
    expect(table('[{"a":["x"]},{"a":["y"]}]', { arrays: 'index' })).toMatchObject({
      headers: ['a.0'],
      collisions: 0,
      csv: 'a.0\r\nx\r\ny\r\n',
    });
    expect(table(mixed, { arrays: 'keep' })).toMatchObject({
      headers: ['a', 'a.0'],
      collisions: 0,
    });
    expect(table(mixed, { arrays: 'explode' })).toMatchObject({
      headers: ['a', 'a.0'],
      collisions: 0,
    });

    // Separate paths can push column count past the 200-column limit.
    const arr = Array.from({ length: 101 }, (_, i) => i);
    const obj = Object.fromEntries(arr.map((i) => [String(i), i]));
    expect(() => table(JSON.stringify([{ a: arr }, { a: obj }]), { arrays: 'index' })).toThrow(/200 columns/);
  });
});
