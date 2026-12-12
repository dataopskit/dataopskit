import { describe, expect, it } from 'vitest';
import { blobText, cellText, claimedFileText } from './logic.ts';
import { parseDuckType, tryParseDuckType } from './types.ts';

describe('claimedFileText (#5)', () => {
  const enc = new TextEncoder();
  it('reads UTF-8 and drops a byte order mark', () => {
    expect(claimedFileText('q.sql', enc.encode('SELECT \'é\''))).toEqual({ ok: true, text: "SELECT 'é'" });
    expect(claimedFileText('q.sql', new Uint8Array([0xef, 0xbb, 0xbf, 0x31]))).toEqual({ ok: true, text: '1' });
    expect(claimedFileText('q.sql', new Uint8Array())).toEqual({ ok: true, text: '' });
  });
  it('refuses UTF-16 with a reason instead of garbling it', () => {
    for (const bom of [[0xff, 0xfe], [0xfe, 0xff]]) {
      const r = claimedFileText('q.sql', new Uint8Array([...bom, 0x53, 0x00]));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.diagnostic).toMatchObject({ code: 'INVALID_FORMAT', message: expect.stringContaining('UTF-16') });
    }
  });
  it('refuses invalid UTF-8 (Windows-1252, a cut sequence)', () => {
    for (const bytes of [[0x53, 0xe9, 0x31], [0x31, 0xe2, 0x82]]) {
      const r = claimedFileText('q.sql', new Uint8Array(bytes));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.diagnostic.message).toContain('not UTF-8');
    }
  });
});

describe('cellText (#5)', () => {
  it('shows raw bytes as a BLOB, never as {"0":97,…}', () => {
    expect(cellText(new Uint8Array([97, 98, 99, 0xaa, 0x5c, 0]))).toBe('abc\\xAA\\x5C\\x00');
    expect(blobText(new Uint8Array())).toBe('');
    expect(cellText({ b: new Uint8Array([97]), l: [new Uint8Array([1])] })).toBe('{"b":"a","l":["\\\\x01"]}');
  });
  it('keeps other values as before and never throws on a bigint', () => {
    expect(cellText('x')).toBe('x');
    expect(cellText(12.5)).toBe('12.5');
    expect(cellText(null)).toBe('NULL');
    expect(cellText({ n: 9007199254740993n })).toBe('{"n":"9007199254740993"}');
  });
});

describe('cellText with a column type (#133)', () => {
  const show = (value: unknown, type: string) => cellText(value, parseDuckType(type));

  it('writes exact numbers inside a value as numbers, with every digit', () => {
    expect(show({ n: '1' }, 'STRUCT(n BIGINT)')).toBe('{"n":1}');
    expect(show(['1', '2'], 'BIGINT[]')).toBe('[1,2]');
    expect(show(['9223372036854775807', '-9007199254740993'], 'BIGINT[2]')).toBe('[9223372036854775807,-9007199254740993]');
    expect(show(['10000000000000000003'], 'HUGEINT[]')).toBe('[10000000000000000003]');
    expect(show(['12.50', '-0.05'], 'DECIMAL(10,2)[]')).toBe('[12.50,-0.05]');
    expect(show({ a: [{ b: '5' }] }, 'STRUCT(a STRUCT(b UBIGINT)[])')).toBe('{"a":[{"b":5}]}');
    expect(show([{ key: '1', value: 'x' }, { key: '2', value: '7' }], 'MAP(BIGINT, VARCHAR)')).toBe('[{"key":1,"value":"x"},{"key":2,"value":"7"}]');
  });

  it('keeps quotes on text, even text that looks like a number', () => {
    expect(show({ n: '1', s: '1' }, 'STRUCT(n BIGINT, s VARCHAR)')).toBe('{"n":1,"s":"1"}');
    expect(show(['1', 'a"b', ''], 'VARCHAR[]')).toBe('["1","a\\"b",""]');
    expect(show(['2024-02-29'], 'DATE[]')).toBe('["2024-02-29"]');
    expect(show({ 'a "b", c': '1' }, 'STRUCT("a ""b"", c" BIGINT)')).toBe('{"a \\"b\\", c":1}');
  });

  it('keeps NULL, booleans, floats and BLOBs as they were', () => {
    expect(show([null, 1.5], 'DOUBLE[]')).toBe('[null,1.5]');
    expect(show({ n: null, b: true }, 'STRUCT(n BIGINT, b BOOLEAN)')).toBe('{"n":null,"b":true}');
    expect(show({ b: new Uint8Array([1]) }, 'STRUCT(b BLOB)')).toBe('{"b":"\\\\x01"}');
    expect(show([], 'BIGINT[]')).toBe('[]');
    expect(show('1', 'BIGINT')).toBe('1');
    expect(show(null, 'BIGINT[]')).toBe('NULL');
  });

  it('falls back to the value alone when the type is unknown', () => {
    expect(tryParseDuckType('STRUCT(')).toBeUndefined();
    expect(cellText(['1'], tryParseDuckType('STRUCT('))).toBe('["1"]');
  });
});
