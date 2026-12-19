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
