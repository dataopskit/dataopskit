/**
 * CSV column types for DAT-03 (spec.md, "CSV types"). Pure: every rule reads the field's text
 * (its lexeme) as written, so a type is chosen only when the engine will read every value back
 * without changing it. DOUBLE is the one approximate type: it keeps 15 significant digits, not
 * the exact decimal (see doubleShape). No number passes through JavaScript arithmetic: digits are counted, and
 * the comparisons against the 64-bit range and against 2^53 (exact DOUBLE integers) use BigInt.
 *
 * A column's tally keeps one flag per type family. Each present lexeme (not an unquoted empty
 * field) clears the families it doesn't fit, so a column is typed from every record, not a sample.
 */

/** DuckDB's largest DECIMAL precision. Wider decimal columns stay VARCHAR. */
export const MAX_DECIMAL_PRECISION = 38;
/**
 * DOUBLE (IEEE 754 binary64) is approximate: a decimal of up to 15 significant digits reads back
 * with the same digits, but the stored binary value can differ from the exact decimal.
 */
export const MAX_DOUBLE_DIGITS = 15;
/** 2^53: every integer of at most this size is exact in binary64; past it, integers can round. */
export const MAX_EXACT_DOUBLE_INTEGER = 2n ** 53n;
/** Decimal exponents of normal binary64 values that hold 15 significant digits: 1e-307 … 9.99e307. */
const MIN_DOUBLE_EXPONENT = -307;
const MAX_DOUBLE_EXPONENT = 307;

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const CANONICAL_INT = /^-?(?:0|[1-9][0-9]*)$/;
const DECIMAL = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
const SCIENTIFIC = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]{1,6}))?$/;
const BOOLEAN = /^(?:true|false)$/i;
const DATE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const TIMESTAMP = /^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,6})?(Z|[+-]([0-9]{2})(?::?([0-9]{2}))?)?$/;

/** A canonical signed 64-bit integer: no sign on zero, no plus, no leading zeros, no spaces. */
export function isCanonicalInt64(lexeme: string): boolean {
  if (lexeme.length > 20 || !CANONICAL_INT.test(lexeme) || lexeme === '-0') return false;
  if (lexeme.length < 19) return true;
  const value = BigInt(lexeme);
  return value >= INT64_MIN && value <= INT64_MAX;
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** A real proleptic Gregorian date, years 0001 to 9999. */
export function isCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  return day <= (month === 2 && isLeap(year) ? 29 : DAYS[month - 1]!);
}

/** An ISO date, YYYY-MM-DD, that exists on the calendar. */
export function isIsoDate(lexeme: string): boolean {
  const m = DATE.exec(lexeme);
  return m !== null && isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]));
}

/**
 * An ISO timestamp: a date, T or one space, HH:MM:SS (00:00:00 to 23:59:59), up to six fraction
 * digits, then optionally Z or an offset ±HH, ±HHMM or ±HH:MM (hours 00–23, minutes 00–59).
 * Returns 'local' without a zone, 'zoned' with one, or null.
 */
export function timestampKind(lexeme: string): 'local' | 'zoned' | null {
  const m = TIMESTAMP.exec(lexeme);
  if (!m || !isCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) return null;
  if (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59) return null;
  if (m[7] === undefined) return 'local';
  if (m[7] !== 'Z' && (Number(m[8]) > 23 || Number(m[9] ?? 0) > 59)) return null;
  return 'zoned';
}

/**
 * The parts of a plain decimal (an integer, or digits.digits): integer digits that count toward
 * precision (a lone 0 counts none) and fraction digits. Null for anything else, and for a
 * negative zero, whose sign the engine would drop.
 */
export function decimalShape(lexeme: string): { integerDigits: number; scale: number } | null {
  const m = DECIMAL.exec(lexeme);
  if (!m) return null;
  const [, sign, whole, fraction = ''] = m;
  if (sign && whole === '0' && !/[1-9]/.test(fraction)) return null;
  return { integerDigits: whole === '0' ? 0 : whole!.length, scale: fraction.length };
}

/**
 * A number DOUBLE may hold, or null. Zero is fine; negative zero is not. DOUBLE is approximate,
 * as the owner decided on #92 (spec.md, the DOUBLE row of "CSV types"):
 *
 * - Written without an exponent and with no non-zero fraction digit (`1234`, `1234.00`): an
 *   integer, so its absolute value must be at most 2^53 (compared with BigInt). Every such integer
 *   is exact in binary64, so plain whole numbers never round. Trailing zeros don't make a larger
 *   one safe: `1234567890123450000` has 15 significant digits but would be stored as
 *   1234567890123450112, so it stays text.
 * - Any other plain decimal (`0.25`), or a number with an exponent (e or E, optional sign, up to
 *   six digits): at most 15 significant digits, and a decimal exponent from −307 to 307, so it
 *   neither overflows nor loses digits as a subnormal. Its 15 digits read back as written (the
 *   preview shows the written value), but the stored binary value is approximate: `123456789012345e4`
 *   is stored as 1234567890123450112, which a cast to an integer type in SQL shows, and `0.1` is
 *   not stored exactly either. The writer chose float notation, so `6.02e23` still imports as a
 *   number. A plain decimal with a non-zero fraction digit and at most 15 significant digits has
 *   an integer part below 10^14, so its integer part is exact.
 *
 * Returns whether the lexeme has an exponent.
 */
export function doubleShape(lexeme: string): { exponent: boolean } | null {
  const m = SCIENTIFIC.exec(lexeme);
  if (!m) return null;
  const [, sign, whole, fraction = '', exp] = m;
  const digits = `${whole}${fraction}`;
  const first = digits.search(/[1-9]/);
  if (first < 0) return sign ? null : { exponent: exp !== undefined };
  if (exp === undefined && !/[1-9]/.test(fraction)) {
    // 2^53 has 16 digits; the length check keeps BigInt off very long lexemes.
    return whole!.length <= 16 && BigInt(whole!) <= MAX_EXACT_DOUBLE_INTEGER ? { exponent: false } : null;
  }
  const significant = digits.slice(first).replace(/0+$/, '');
  if (significant.length > MAX_DOUBLE_DIGITS) return null;
  // value = d.ddd × 10^magnitude
  const magnitude = Number(exp ?? 0) + (whole!.length - 1 - first);
  if (magnitude < MIN_DOUBLE_EXPONENT || magnitude > MAX_DOUBLE_EXPONENT) return null;
  return { exponent: exp !== undefined };
}

/** Accumulates one CSV column's lexemes and decides its type (spec.md, "CSV types"). */
export class TypeTally {
  private present = false;
  private bool = true;
  private int = true;
  private dec = true;
  private point = false;
  private integerDigits = 0;
  private scale = 0;
  private dbl = true;
  private exponent = false;
  private date = true;
  private local = true;
  private zoned = true;
  private open = true;

  /** Adds one present lexeme: a quoted or non-empty field. Unquoted empty fields are NULL and skip this. */
  add(lexeme: string): void {
    this.present = true;
    if (!this.open) return;
    if (this.bool && !BOOLEAN.test(lexeme)) this.bool = false;
    if (this.int && !isCanonicalInt64(lexeme)) this.int = false;
    if (this.dec) {
      const shape = decimalShape(lexeme);
      if (!shape) this.dec = false;
      else {
        if (shape.scale > 0) this.point = true;
        this.integerDigits = Math.max(this.integerDigits, shape.integerDigits);
        this.scale = Math.max(this.scale, shape.scale);
        if (this.integerDigits + this.scale > MAX_DECIMAL_PRECISION) this.dec = false;
      }
    }
    if (this.dbl) {
      const shape = doubleShape(lexeme);
      if (!shape) this.dbl = false;
      else if (shape.exponent) this.exponent = true;
    }
    if (this.date && !isIsoDate(lexeme)) this.date = false;
    if (this.local || this.zoned) {
      const kind = timestampKind(lexeme);
      if (kind !== 'local') this.local = false;
      if (kind !== 'zoned') this.zoned = false;
    }
    this.open = this.bool || this.int || this.dec || this.dbl || this.date || this.local || this.zoned;
  }

  private decimalType(): string {
    return `DECIMAL(${Math.max(this.integerDigits + this.scale, 1)},${this.scale})`;
  }

  /**
   * The inferred type: the first of BOOLEAN, BIGINT, DECIMAL(p,s) (needs a value with a decimal
   * point), DOUBLE (needs a value with an exponent), DATE, TIMESTAMP and TIMESTAMPTZ that every
   * present value fits; otherwise VARCHAR, also for a column with no present value.
   */
  inferred(): string {
    if (!this.present) return 'VARCHAR';
    if (this.bool) return 'BOOLEAN';
    if (this.int) return 'BIGINT';
    if (this.dec && this.point) return this.decimalType();
    if (this.dbl && this.exponent) return 'DOUBLE';
    if (this.date) return 'DATE';
    if (this.local) return 'TIMESTAMP';
    if (this.zoned) return 'TIMESTAMPTZ';
    return 'VARCHAR';
  }

  /**
   * Every type the engine reads every present value as without changing it, in the inference
   * order, ending with VARCHAR. The Preview offers these as overrides. A column with no present
   * value offers VARCHAR only.
   */
  choices(): string[] {
    if (!this.present) return ['VARCHAR'];
    const out: string[] = [];
    if (this.bool) out.push('BOOLEAN');
    if (this.int) out.push('BIGINT');
    if (this.dec) out.push(this.decimalType());
    if (this.dbl) out.push('DOUBLE');
    if (this.date) out.push('DATE');
    if (this.local) out.push('TIMESTAMP');
    if (this.zoned) out.push('TIMESTAMPTZ');
    out.push('VARCHAR');
    return out;
  }
}
