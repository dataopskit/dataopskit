import { expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { run, type Options } from './logic.ts';
import { dat20Tool } from './tool.ts';
function convert(text: string, opts: Partial<Options> = {}) {
  const r = run({ text, table: 'orders' }, { ...dat20Tool.sample.options, ...opts });
  if (!r.ok) throw Error(r.diagnostics[0]!.message);
  return r.output;
}
it.each([
  ['id | city\n---+----\n1 | Київ\n(1 row)'],
  ['+---+-----+\n|id |city |\n+---+-----+\n|1  |Київ |\n+---+-----+\n1 Row(s) produced'],
  ['┌────┬──────┐\n│ id │ city │\n├────┼──────┤\n│ 1  │ Київ │\n└────┴──────┘'],
  ['|id|city|\n|---|---|\n|1|Київ|'],
  ['id\tcity\n1\tКиїв'],
  ['<table><tr><th>id</th><th>city</th></tr><tr><td>1</td><td>Київ</td></tr></table>'],
])('parses %s', (s) => expect(convert(s).text).toBe('id,city\r\n1,Київ'));
it('handles HTML entities, hidden script content and line breaks without evaluating tags', () => {
  const t = convert(
    '<table><tr><td>note</td></tr><tr><td title=">">a&amp;b<br><b>c</b><script>bad</script></td></tr></table>',
  );
  expect(t.preview).toEqual([['a&b\nc']]);
});
it('keeps empty cells, pipes and explicit wraps', () => {
  expect(convert('a\tb\n"x\ny"\t').preview).toEqual([['x\ny', '']]);
  expect(convert('|a|b|\n|---|---|\n|x\\|y||').preview).toEqual([['x|y', '']]);
  expect(convert('a | b\n--+--\nx | foo+\n  | bar').preview).toEqual([['x', 'foo\nbar']]);
});
it('uses the selected column and shares SQL list escaping', () => {
  const out = convert('name\tid\na\t007\nb\t007\nc\tNULL\nd\t', { column: 1, format: 'in' });
  expect(out.text).toBe("IN ('007')");
  expect(out.stats).toContain('1 blank and 1 NULL');
  expect(convert("O'Brien\nA", { format: 'values', header: false, dialect: 'bigquery' }).text).toContain('UNNEST');
});
it('rejects ragged tables, oversized inputs and invalid targets', () => {
  expect(() => convert('a\tb\n1')).toThrow();
  expect(() => convert('a'.repeat(262145))).toThrow();
  expect(run({ text: 'a\n1', table: 'x; SELECT 2' }, { ...dat20Tool.sample.options, format: 'insert' }).ok).toBe(
    false,
  );
});
it('quotes SQL identifiers and values for SQL Studio', async () => {
  const e = new NodeDuckDBEngine();
  await e.ready();
  try {
    const out = convert("id\tname\n007\tO'Brien", { format: 'insert' });
    expect((await e.query(out.query)).rows[0]).toMatchObject({ id: '007', name: "O'Brien" });
    await e.query('CREATE TABLE orders (id VARCHAR, name VARCHAR)');
    await e.query(out.text);
    expect((await e.query('SELECT * FROM orders')).rows[0]?.id).toBe('007');
  } finally {
    await e.close();
  }
});
it('preserves one-column psql blank and dash values, and ignores surrounding blank lines on a box', () => {
  expect(convert('code\n-----\n -\n   \n END\n(3 rows)').preview).toEqual([['-'], [''], ['END']]);
  expect(convert('\n+---+\n|a  |\n+---+\n|abc|\n+---+').preview).toEqual([['abc']]);
});
it('escapes Markdown pipes and rejects merged HTML cells', () => {
  expect(convert('a\tb\n1\tx|y', { format: 'markdown' }).text).toContain('x\\|y');
  expect(() => convert('<table><tr><td colspan="2">x</td></tr></table>')).toThrow(/Unmerge/);
});

it.each([
  'colspan="1" rowspan="1"',
  "COLSPAN='1' rowspan=1",
  'aria-colspan="2" data-rowspan="4" data-colspan="2"',
  'title="colspan=2"',
])('allows unmerged cells with %s', (attrs) => {
  expect(
    convert('<table><tr><th ' + attrs + '>a</th></tr><tr><td ' + attrs + '>1</td></tr></table>').preview,
  ).toEqual([['1']]);
});
it.each(['rowspan="0"', "colspan='2'", 'ROWSPAN=no', 'colspan', 'data-x="1" colspan=3'])(
  'rejects actual spans and malformed values %s',
  (attrs) => {
    expect(() => convert('<table><tr><th>a</th></tr><tr><td ' + attrs + '>1</td></tr></table>')).toThrow(
      /Unmerge/,
    );
  },
);
it('distinguishes psql wraps from literal plus signs and keeps multiple continuation lines', () => {
  expect(convert(' id | grade | lang\n----+-------+-----\n 1  | A+    | C++\n 2  | B     | Go').preview).toEqual([
    ['1', 'A+', 'C++'],
    ['2', 'B', 'Go'],
  ]);
  expect(convert(' id | grade\n----+------\n 1  | A+').preview).toEqual([['1', 'A+']]);
  expect(convert('id | v\n---+----\n1  | a +\n   | b +\n   | c\n2  | 100+\n3  | UTC+').preview).toEqual([
    ['1', 'a\nb\nc'],
    ['2', '100+'],
    ['3', 'UTC+'],
  ]);
});
it('keeps empty Markdown cells with and without borders', () => {
  expect(convert('a | b | c\n--- | --- | ---\n1 | 2 |').preview).toEqual([['1', '2', '']]);
  expect(convert('| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | |').preview).toEqual([
    ['1', '2'],
    ['3', ''],
  ]);
});

it('keeps TSV columns in Auto for single rows, leading empty cells, trailing empty columns, CRLF and quoted line breaks', () => {
  const single = convert('a\tb\tc', { header: false });
  expect(single.detected).toBe('tsv');
  expect(single.columns).toEqual(['column_1', 'column_2', 'column_3']);
  expect(single.preview).toEqual([['a', 'b', 'c']]);
  expect(() => convert('a\tb\tc', { header: true })).toThrow(/1–25,000 data rows/);

  const leadingEmpty = convert('\ta\n\tb', { header: false });
  expect(leadingEmpty.detected).toBe('tsv');
  expect(leadingEmpty.columns).toEqual(['column_1', 'column_2']);
  expect(leadingEmpty.preview).toEqual([
    ['', 'a'],
    ['', 'b'],
  ]);

  const trailingEmptyAndCrlf = convert('id\tname\tnote\r\n1\t"line1\r\nline2"\t\r\n2\t\t\r\n');
  expect(trailingEmptyAndCrlf.detected).toBe('tsv');
  expect(trailingEmptyAndCrlf.columns).toEqual(['id', 'name', 'note']);
  expect(trailingEmptyAndCrlf.preview).toEqual([
    ['1', 'line1\nline2', ''],
    ['2', '', ''],
  ]);
});

it('accepts a table at exactly 256 KiB and rejects one byte over', () => {
  const max = dat20Tool.limits.maxInputBytes!;
  expect(max).toBe(262_144);
  const header = 'id\tval\n';
  const row = '1\t' + 'x'.repeat(max - header.length - 2);
  const exact = header + row;
  expect(exact.length).toBe(max);
  expect(convert(exact).rowCount).toBe(1);
  expect(() => convert(exact + 'x')).toThrow(/256 KiB/);
});

it('refuses raw NUL characters in pasted tables and warns if HTML entities decode to NUL', () => {
  const raw = run(
    { text: 'id\tval\n1\tfoo\0bar', table: 'orders' },
    { ...dat20Tool.sample.options, source: 'tsv', format: 'in', column: 1, dialect: 'postgres' },
  );
  expect(raw.ok).toBe(false);
  if (!raw.ok) expect(raw.diagnostics[0]?.message).toContain('NUL');
});
