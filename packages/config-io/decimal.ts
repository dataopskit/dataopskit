/**
 * Decimal numbers that a 64-bit float changes, compared and written as text so that no digit is
 * lost. Pure TypeScript, no DOM.
 */
import type { ConfigFloat } from '@dataopskit/config-io/types';

/** JSON, YAML 1.2 core and TOML decimals: an optional sign, digits (with TOML's _), a fraction, an exponent. */
const DECIMAL_RE = /^([+-]?)(\d[\d_]*)?(?:(\.)([\d_]*))?(?:[eE]([+-]?\d[\d_]*))?$/;
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/**
 * The value of a decimal literal, as text that is equal for equal values: 1.50, 15e-1 and +1.5 all
 * give 15e-1. Null for anything else, such as .inf. Exponents aren't expanded, so 1e999999 is cheap.
 */
export function decimalKey(raw: string): string | null {
  const match = DECIMAL_RE.exec(raw);
  const whole = match?.[2]?.replaceAll('_', '') ?? '';
  const fraction = match?.[4]?.replaceAll('_', '') ?? '';
  if (!match || !(whole || fraction)) return null;
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const scale = BigInt((match[5] ?? '0').replaceAll('_', '')) + BigInt(digits.length - end - fraction.length);
  return `${match[1] === '-' ? '-' : ''}${digits.slice(0, end)}e${scale}`;
}

/** True when `written` stands for another value than the decimal literal `raw`. */
export function changesDecimal(raw: string, written: string): boolean {
  const key = decimalKey(raw);
  return key !== null && key !== decimalKey(written);
}

/** A 64-bit float as JSON and YAML output writes it: a whole one keeps .0, so it stays a decimal. */
export function floatText(value: number): string {
  if (Number.isNaN(value)) return '.nan';
  if (!Number.isFinite(value)) return value < 0 ? '-.inf' : '.inf';
  if (Object.is(value, -0)) return '-0.0';
  const text = String(value);
  return Number.isInteger(value) && !text.includes('e') ? `${text}.0` : text;
}

/** True when writing this number the way JavaScript prints it would change its value. */
export function isRounded(node: ConfigFloat): boolean {
  return changesDecimal(node.raw, floatText(node.value));
}

/** The source digits of a decimal literal, in a form that JSON and YAML both read as a decimal. */
export function exactText(raw: string): string {
  if (JSON_NUMBER_RE.test(raw)) return raw;
  const [, sign, whole = '', point, fraction = '', exponent] = DECIMAL_RE.exec(raw)!;
  const plain = (digits: string) => digits.replaceAll('_', '');
  return (
    (sign === '-' ? '-' : '') +
    (plain(whole).replace(/^0+/, '') || '0') +
    (point ? `.${plain(fraction) || '0'}` : '') +
    (exponent ? `e${plain(exponent)}` : '')
  );
}
