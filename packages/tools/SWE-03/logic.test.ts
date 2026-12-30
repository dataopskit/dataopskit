import { expect, it } from 'vitest';
import { run, type Options } from './logic.ts';
const diff = (before: string, after: string, format: Options['format'] = 'json') =>
  run({ before, after }, { format });
it('ignores order and keeps integers exact', () => {
  expect(diff('{"a":1,"b":null}', '{"b":null,"a":1}')).toMatchObject({ ok: true, output: { total: 0 } });
  expect(diff('9007199254740992', '9007199254740993')).toMatchObject({ output: { total: 1 } });
});
it('uses positions, distinguishes null from absent and escapes path keys', () => {
  expect(diff('{"a.b":[1,null]}', '{"a.b":["1",1,null]}')).toMatchObject({
    output: {
      total: 3,
      changes: [{ path: '$["a.b"][0]', kind: 'Type changed' }, { kind: 'Type changed' }, { kind: 'Added' }],
    },
  });
});
it('checks both documents and rejects duplicates, custom tags and cycles', () => {
  for (const text of ['x: 1\nx: 2', 'x: [', 'x: !custom abc', 'x: &x [*x]', 'x: 1\n---\nx: 2'])
    expect(diff('x: true', text, 'yaml').ok).toBe(false);
  expect(diff('{}', '{"a":1,"a":2}').ok).toBe(false);
  expect(diff('x: &y hi\nz: *y', 'z: hi\nx: hi', 'yaml')).toMatchObject({ output: { total: 0 } });
});
it('aligns lines after an insertion and handles final newlines', () => {
  expect(diff('a\r\nb', 'a\nx\nb', 'text')).toMatchObject({
    output: { total: 1, changes: [{ path: 'After line 2', after: 'x' }] },
  });
  expect(diff('a', 'a\n', 'text')).toMatchObject({ output: { total: 1 } });
});
it('bounds both matrix and preview', () => {
  expect(diff('a\n'.repeat(1500), 'b\n'.repeat(1500), 'text')).toMatchObject({
    ok: false,
    diagnostics: [{ code: 'DIFF_LIMIT' }],
  });
  expect(diff('', 'a\n'.repeat(550), 'text')).toMatchObject({ output: { clipped: true, total: 551 } });
});

it('compares decimal JSON values independently of formatting without rounding distinct values', () => {
  expect(diff('[1,0,12.3400]', '[1e0,-0.0,1234e-2]')).toMatchObject({ output: { total: 0 } });
  expect(diff('9007199254740992.0', '9007199254740993.0')).toMatchObject({ output: { total: 1 } });
});
it('shows added, removed and type-changed JSON numbers as they were typed', () => {
  const both = '{"n":9007199254740993.0,"m":1e-400,"p":1.50}';
  expect(diff('{}', both)).toMatchObject({
    output: { changes: [{ after: '9007199254740993.0' }, { after: '1e-400' }, { after: '1.50' }] },
  });
  expect(diff(both, '{}')).toMatchObject({
    output: { changes: [{ before: '9007199254740993.0' }, { before: '1e-400' }, { before: '1.50' }] },
  });
  expect(diff('{"n":"x"}', '{"n":0.1234567890123456789}')).toMatchObject({
    output: { changes: [{ kind: 'Type changed', after: '0.1234567890123456789' }] },
  });
  expect(diff('{"n":0.1234567890123456789}', '{"n":"x"}')).toMatchObject({
    output: { report: 'Type changed · $.n\n− 0.1234567890123456789\n+ "x"' },
  });
});
it('sees YAML decimals that a 64-bit float would make equal, and ignores how one is written', () => {
  expect(diff('n: 9007199254740992.0', 'n: 9007199254740993.0', 'yaml')).toMatchObject({
    output: { changes: [{ kind: 'Changed', before: '9007199254740992.0', after: '9007199254740993.0' }] },
  });
  expect(diff('n: 1e-400', 'n: 0.0', 'yaml')).toMatchObject({ output: { total: 1 } });
  for (const [a, b] of [
    ['0.1234567890123456789', '0.12345678901234567890'],
    ['1.50', '15e-1'],
    ['.inf', '.Inf'],
    ['.nan', '.NaN'],
  ])
    expect(diff('n: ' + a, 'n: ' + b, 'yaml')).toMatchObject({ output: { total: 0 } });
});
it('refuses YAML whose aliases add more than 8 MiB of text, and compares smaller expansions', () => {
  const doc = (text: string, count: number) => `- &a ${text}\n${Array.from({ length: count }, () => '- *a').join('\n')}`;
  const big = 'x'.repeat(100 * 1024);
  expect(diff(doc(big, 99), doc(big, 1), 'yaml')).toMatchObject({ ok: false, diagnostics: [{ code: 'EXPANSION_LIMIT' }] });
  expect(diff(doc(big, 1), doc(big, 99), 'yaml')).toMatchObject({ ok: false, diagnostics: [{ code: 'EXPANSION_LIMIT' }] });
  expect(diff(doc(big, 80), doc(big, 79), 'yaml')).toMatchObject({ ok: true, output: { total: 1 } });
});
