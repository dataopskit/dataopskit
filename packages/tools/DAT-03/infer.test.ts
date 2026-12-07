import { describe, expect, it } from 'vitest';
import { decimalShape, doubleShape, isIsoDate, timestampKind, TypeTally } from './infer.ts';

/** The inferred type and the override choices for one column of lexemes (null = unquoted empty). */
function column(...lexemes: Array<string | null>): { type: string; choices: string[] } {
  const tally = new TypeTally();
  for (const lexeme of lexemes) if (lexeme !== null) tally.add(lexeme);
  return { type: tally.inferred(), choices: tally.choices() };
}
const typeOf = (...lexemes: Array<string | null>) => column(...lexemes).type;

describe('CSV type inference (spec.md, "CSV types")', () => {
  it('keeps the integer rules: canonical signed 64-bit only', () => {
    expect(typeOf('1', '-2', '0', '9223372036854775807', '-9223372036854775808')).toBe('BIGINT');
    for (const bad of ['01', '+1', '-0', ' 1', '1 ', '9223372036854775808', '1_000', '1,000']) expect(typeOf('1', bad), bad).toBe('VARCHAR');
  });

  it('infers DECIMAL(p,s) from the widest integer part and the longest fraction', () => {
    expect(typeOf('129.90', '15.00', '2450.00')).toBe('DECIMAL(6,2)');
    expect(typeOf('0.5', '0.25')).toBe('DECIMAL(2,2)');
    expect(typeOf('-0.5', '0.125', '12')).toBe('DECIMAL(5,3)');
    expect(typeOf('1.0')).toBe('DECIMAL(2,1)');
    // Integers join a decimal column; a column needs one decimal point to be DECIMAL.
    expect(typeOf('15', '1.5')).toBe('DECIMAL(3,1)');
    // Integers beyond BIGINT become DECIMAL only next to a decimal point.
    expect(typeOf('9223372036854775808')).toBe('VARCHAR');
    expect(typeOf('9223372036854775808', '0.5')).toBe('DECIMAL(20,1)');
  });

  it('keeps leading zeros, bare points, negative zero and spaces as text', () => {
    for (const bad of ['007.50', '.5', '5.', '-0.0', '-0.00', '1.5 ', '1,5', '+1.5', '1.2.3', 'NaN', 'Infinity']) {
      expect(typeOf('1.5', bad), bad).toBe('VARCHAR');
    }
    expect(typeOf('0.0', '-0.5')).toBe('DECIMAL(1,1)');
  });

  it('caps DECIMAL at 38 digits and falls back to VARCHAR, never to a rounding type', () => {
    const d38 = `${'9'.repeat(36)}.99`;
    expect(typeOf(d38)).toBe('DECIMAL(38,2)');
    expect(typeOf(`${'9'.repeat(37)}.99`)).toBe('VARCHAR'); // 39 digits
    expect(typeOf(`0.${'1'.repeat(38)}`)).toBe('DECIMAL(38,38)');
    expect(typeOf(`0.${'1'.repeat(39)}`)).toBe('VARCHAR');
    // 36 integer digits in one value and 3 fraction digits in another also need 39.
    expect(typeOf('9'.repeat(36) + '.5', '0.125')).toBe('VARCHAR');
  });

  it('infers DOUBLE only for a column with an exponent, and only when DOUBLE keeps every value', () => {
    expect(typeOf('1e5', '1.5E-3', '-2.5e+10', '1E05', '0.25', '7')).toBe('DOUBLE');
    expect(typeOf('0e0', '1e5')).toBe('DOUBLE');
    // An integer past 2^53, or a value with more than 15 significant digits, would round: text.
    expect(typeOf('1e5', '9007199254740993')).toBe('VARCHAR');
    expect(typeOf('1.23456789012345e5')).toBe('DOUBLE');
    expect(typeOf('1.234567890123456e5')).toBe('VARCHAR');
    // Overflow, subnormals and negative zero: text.
    expect(typeOf('1e308')).toBe('VARCHAR');
    expect(typeOf('9.99e307')).toBe('DOUBLE');
    expect(typeOf('1e-307')).toBe('DOUBLE');
    expect(typeOf('1e-308')).toBe('VARCHAR');
    expect(typeOf('1e400')).toBe('VARCHAR');
    expect(typeOf('-0e0')).toBe('VARCHAR');
    expect(typeOf('1e5', '01e5')).toBe('VARCHAR');
    expect(typeOf('1e5', '1e')).toBe('VARCHAR');
    expect(typeOf('1e5', '1e1234567')).toBe('VARCHAR');
  });

  it('infers DATE for real ISO calendar dates only', () => {
    expect(typeOf('2026-11-02', '2024-02-29', '0001-01-01', '9999-12-31')).toBe('DATE');
    for (const bad of ['2026-02-30', '2025-02-29', '1900-02-29', '0000-01-01', '2026-13-01', '2026-1-2', '2026/11/02', '02/11/2026', '20261102']) {
      expect(typeOf('2026-11-02', bad), bad).toBe('VARCHAR');
    }
    expect(typeOf('2000-02-29')).toBe('DATE');
    expect(isIsoDate('2026-04-31')).toBe(false);
  });

  it('infers TIMESTAMP for local ISO timestamps with T or a space and up to microseconds', () => {
    expect(typeOf('2026-11-02T09:15:00', '2026-11-02 09:15:00.5', '2026-11-02T23:59:59.999999')).toBe('TIMESTAMP');
    for (const bad of ['2026-11-02T09:15', '2026-11-02T09:15:00.1234567', '2026-11-02T24:00:00', '2026-11-02T09:60:00', '2026-11-02T09:15:60', '2026-11-02t09:15:00', '2026-11-02  09:15:00', '2026-02-30T00:00:00']) {
      expect(typeOf('2026-11-02T09:15:00', bad), bad).toBe('VARCHAR');
    }
  });

  it('infers TIMESTAMPTZ for Z or an offset, and VARCHAR when zoned and local values mix', () => {
    expect(typeOf('2026-11-02T09:15:00Z', '2026-11-02T10:15:00+01:00', '2026-11-02 04:15:00-05', '2026-11-02T14:45:00+0530')).toBe('TIMESTAMPTZ');
    expect(typeOf('2026-11-02T09:15:00Z', '2026-11-02T09:15:00')).toBe('VARCHAR');
    for (const bad of ['2026-11-02T09:15:00z', '2026-11-02T09:15:00+24:00', '2026-11-02T09:15:00+05:60', '2026-11-02T09:15:00 +01:00', '2026-11-02T09:15:00+1', '2026-11-02T09:15:00UTC']) {
      expect(typeOf('2026-11-02T09:15:00Z', bad), bad).toBe('VARCHAR');
    }
    expect(timestampKind('2026-11-02T09:15:00-23:59')).toBe('zoned');
  });

  it('keeps dates and timestamps apart', () => {
    expect(typeOf('2026-11-02', '2026-11-02T09:15:00')).toBe('VARCHAR');
  });

  it('infers BOOLEAN for true and false in any letter case, and nothing else', () => {
    expect(typeOf('true', 'false', 'TRUE', 'False', 'tRuE')).toBe('BOOLEAN');
    for (const bad of ['yes', 'no', 't', 'f', 'y', 'n', 'on', '1', '0', ' true', 'true ']) expect(typeOf('true', bad), bad).toBe('VARCHAR');
    expect(typeOf('1', '0')).toBe('BIGINT');
  });

  it('offers DOUBLE for an integer written without an exponent only up to 2^53 (Codex review on #92)', () => {
    // 15 significant digits, but 1234567890123450000 is stored as 1234567890123450112.
    for (const big of ['1234567890123450000', '-1234567890123450000', '1234567890123450000.0', '9007199254740993', '10000000000000000']) {
      expect(column('1e0', big), big).toEqual({ type: 'VARCHAR', choices: ['VARCHAR'] });
      expect(column(big).choices, big).not.toContain('DOUBLE');
    }
    // Every integer up to 2^53 is exact, even with 16 digits.
    for (const exact of ['9007199254740992', '-9007199254740992', '9007199254740992.000', '1000000000000000']) {
      expect(column('1e0', exact).type, exact).toBe('DOUBLE');
    }
    expect(column('9007199254740992').choices).toEqual(['BIGINT', 'DECIMAL(16,0)', 'DOUBLE', 'VARCHAR']);
    // A number written with an exponent keeps the 15-digit rule: the writer chose float notation.
    expect(typeOf('1.23456789012345e18')).toBe('DOUBLE');
    expect(typeOf('1.234567890123456e18')).toBe('VARCHAR');
  });

  it('keeps exponent forms with 15 significant digits eligible for DOUBLE, which is approximate (owner on #92)', () => {
    // Stored as 1234567890123450112: a documented limit of DOUBLE, not a reason for text.
    expect(column('1e0', '123456789012345e4')).toEqual({ type: 'DOUBLE', choices: ['DOUBLE', 'VARCHAR'] });
    expect(column('123456789012345e4').choices).toEqual(['DOUBLE', 'VARCHAR']);
    expect(column('6.02e23')).toEqual({ type: 'DOUBLE', choices: ['DOUBLE', 'VARCHAR'] });
    expect(column('1e0', '6.02e23', '-6.02E23')).toEqual({ type: 'DOUBLE', choices: ['DOUBLE', 'VARCHAR'] });
    // The same value written as a plain whole number stays text.
    expect(column('1e0', '1234567890123450000')).toEqual({ type: 'VARCHAR', choices: ['VARCHAR'] });
  });

  it('keeps all-NULL columns VARCHAR, ignores NULLs otherwise, and treats empty text as text', () => {
    expect(column(null, null)).toEqual({ type: 'VARCHAR', choices: ['VARCHAR'] });
    expect(typeOf(null, '1.5', null)).toBe('DECIMAL(2,1)');
    expect(typeOf('1.5', '')).toBe('VARCHAR');
    expect(typeOf('NULL', 'NA')).toBe('VARCHAR');
  });

  it('offers every type the values allow, the inferred one first, and VARCHAR last', () => {
    expect(column('1', '25').choices).toEqual(['BIGINT', 'DECIMAL(2,0)', 'DOUBLE', 'VARCHAR']);
    expect(column('129.90', '15.00').choices).toEqual(['DECIMAL(5,2)', 'DOUBLE', 'VARCHAR']);
    expect(column('1e5').choices).toEqual(['DOUBLE', 'VARCHAR']);
    expect(column('true').choices).toEqual(['BOOLEAN', 'VARCHAR']);
    expect(column('2026-11-02').choices).toEqual(['DATE', 'VARCHAR']);
    expect(column('2026-11-02T09:15:00Z').choices).toEqual(['TIMESTAMPTZ', 'VARCHAR']);
    expect(column('x').choices).toEqual(['VARCHAR']);
    // An integer beyond BIGINT with 20 digits: DECIMAL is offered, not inferred.
    expect(column('12345678901234567890')).toEqual({ type: 'VARCHAR', choices: ['DECIMAL(20,0)', 'VARCHAR'] });
  });

  it('reads the shapes it documents', () => {
    expect(decimalShape('0.50')).toEqual({ integerDigits: 0, scale: 2 });
    expect(decimalShape('-120')).toEqual({ integerDigits: 3, scale: 0 });
    expect(decimalShape('-0')).toBeNull();
    expect(doubleShape('1.5')).toEqual({ exponent: false });
    expect(doubleShape('0.000000000000000000012e3')).toEqual({ exponent: true });
    expect(doubleShape('9007199254740992')).toEqual({ exponent: false });
    expect(doubleShape('9007199254740993')).toBeNull();
    expect(doubleShape('1234567890123450000')).toBeNull();
    expect(doubleShape('1234567890123450000.0')).toBeNull();
    expect(doubleShape('1.23456789012345e18')).toEqual({ exponent: true });
  });
});
