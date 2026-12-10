import { describe, expect, it } from 'vitest';
import { blobText, cellText, claimedFileText } from './logic.ts';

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
