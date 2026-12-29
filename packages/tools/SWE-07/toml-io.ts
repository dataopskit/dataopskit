/**
 * Pinned TOML 1.0 wrapper using `smol-toml@1.9.1`.
 * Preserves exact 64-bit integers via BigInt, native TOML dates/times via TomlDate,
 * rejects duplicate keys with line/column, detects TOML `#` comments outside strings,
 * and rejects nulls, non-table roots, and out-of-range integers when writing TOML.
 * Pure TypeScript, no DOM.
 */
import { parse, stringify, TomlDate, TomlError } from 'smol-toml';
import { changesDecimal, floatText } from '@dataopskit/config-io/decimal';
import {
  ConfigParseError,
  isConfigDate,
  isConfigFloat,
  isConfigInt,
  isConfigMap,
  MAX_DEPTH,
  MAX_TOML_INT64,
  MAX_VALUES,
  MIN_TOML_INT64,
  type ConfigMap,
  type ConfigValue,
} from '@dataopskit/config-io/types';

export interface TomlReadReport {
  value: ConfigMap;
  hasComments: boolean;
  dateCount: number;
  /** Raw TOML date/time literals whose sub-millisecond fractional digits were truncated by JS Date. */
  truncatedFractionalDates: string[];
  /** Raw decimal literals that JSON, YAML or TOML output would write with another value. */
  roundedFloats: string[];
}

/** What decides between a key and a value, or a number that isn't part of a date or a time. */
const TOML_TOKEN_RE =
  /[=,[\]{}\n]|(?<![\w.+:-])[+-]?\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?(?![\w.:-])/g;

/** The number literals used as values. A key can look the same: `1e-400 . x = 2`, or `[1e-400]`. */
function* tomlNumbers(codeOnly: string): Generator<string> {
  /** The arrays and inline tables around this point. */
  const open: string[] = [];
  let atValue = false;
  for (const [token] of codeOnly.matchAll(TOML_TOKEN_RE)) {
    if (token === '=') atValue = true;
    else if (token === ',') atValue = open.at(-1) === '[';
    else if (token === '\n') atValue &&= open.length > 0;
    else if (token === '[' || token === '{') {
      // Not at a value, a bracket opens a table header, which is a key up to the end of its line.
      if (!atValue) continue;
      open.push(token);
      atValue = token === '[';
    } else if (token === ']' || token === '}') open.pop();
    else if (atValue) yield token;
  }
}

/** How a float is written in TOML output. smol-toml gives every digit of a whole number, unlike String(). */
export function tomlFloatText(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value < 0 ? '-inf' : 'inf';
  if (Object.is(value, -0)) return '-0.0';
  return Number.isInteger(value) ? value.toFixed(1) : String(value);
}

const SUB_MS_TOML_DATE_RE =
  /(?:\d{4}-\d{2}-\d{2}[Tt ])?\d{2}:\d{2}:\d{2}\.(\d{4,})(?:[Zz]|[+-]\d{2}:\d{2})?/g;

/**
 * Single pass over TOML source outside of basic/literal strings to detect:
 * 1) whether `#` comments exist, and
 * 2) any date/time literal with non-zero fractional seconds beyond milliseconds (3 digits),
 *    which JavaScript `Date` (used by `smol-toml` `TomlDate`) truncates to milliseconds, and
 * 3) any decimal that a 64-bit float changes. smol-toml gives only the float, not the literal.
 */
function scanTomlSource(
  text: string,
): Pick<TomlReadReport, 'hasComments' | 'truncatedFractionalDates' | 'roundedFloats'> {
  let hasComments = false;
  let codeOnly = '';
  let segStart = 0;
  let i = 0;
  const len = text.length;

  const flush = (end: number) => {
    if (end > segStart) codeOnly += text.slice(segStart, end);
  };

  while (i < len) {
    const ch = text[i]!;
    if (ch === '#') {
      hasComments = true;
      flush(i);
      codeOnly += ' ';
      while (i < len && text[i] !== '\n') i++;
      segStart = i;
      continue;
    }
    if (ch === '"') {
      flush(i);
      codeOnly += ' ';
      if (text.startsWith('"""', i)) {
        i += 3;
        while (i < len) {
          if (text[i] === '\\') {
            i += 2;
            continue;
          }
          if (text.startsWith('"""', i)) {
            i += 3;
            while (i < len && text[i] === '"') i++;
            break;
          }
          i++;
        }
      } else {
        i++;
        while (i < len && text[i] !== '\n') {
          if (text[i] === '\\') {
            i += 2;
            continue;
          }
          if (text[i] === '"') {
            i++;
            break;
          }
          i++;
        }
      }
      segStart = i;
      continue;
    }
    if (ch === "'") {
      flush(i);
      codeOnly += ' ';
      if (text.startsWith("'''", i)) {
        i += 3;
        while (i < len) {
          if (text.startsWith("'''", i)) {
            i += 3;
            while (i < len && text[i] === "'") i++;
            break;
          }
          i++;
        }
      } else {
        i++;
        while (i < len && text[i] !== '\n') {
          if (text[i] === "'") {
            i++;
            break;
          }
          i++;
        }
      }
      segStart = i;
      continue;
    }
    i++;
  }
  flush(len);

  const truncatedFractionalDates: string[] = [];
  const seen = new Set<string>();
  SUB_MS_TOML_DATE_RE.lastIndex = 0;
  for (let m = SUB_MS_TOML_DATE_RE.exec(codeOnly); m; m = SUB_MS_TOML_DATE_RE.exec(codeOnly)) {
    const frac = m[1] ?? '';
    // Warn whenever non-zero sub-millisecond digits exist (digits 4+).
    if (/[1-9]/.test(frac.slice(3))) {
      const lit = m[0];
      if (!seen.has(lit) && truncatedFractionalDates.length < 5) {
        seen.add(lit);
        truncatedFractionalDates.push(lit);
      }
    }
  }

  const roundedFloats = new Set<string>();
  for (const literal of tomlNumbers(codeOnly)) {
    if (!/[.eE]/.test(literal)) continue;
    const value = Number(literal.replaceAll('_', ''));
    if (changesDecimal(literal, floatText(value)) || changesDecimal(literal, tomlFloatText(value))) {
      roundedFloats.add(literal);
    }
  }

  return { hasComments, truncatedFractionalDates, roundedFloats: [...roundedFloats] };
}

/**
 * Scan TOML source to detect whether at least one `#` comment appears outside
 * of basic ("...", """...""") and literal ('...', '''...''') strings.
 */
export function hasTomlComments(text: string): boolean {
  return scanTomlSource(text).hasComments;
}

export function parseTomlDocument(rawText: string): TomlReadReport {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const { hasComments, truncatedFractionalDates, roundedFloats } = scanTomlSource(text);

  // Reject blank or comment-only TOML inputs so Clear/empty behaves consistently.
  const stripped = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*#.*$/, '').trim())
    .join('');
  if (!stripped) {
    throw new ConfigParseError('EMPTY_INPUT', 'TOML input is empty or contains only comments.');
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parse(text, {
      integersAsBigInt: true,
      useLegacyDate: true,
      unsafeKeyBehaviour: 'keep',
      maxDepth: MAX_DEPTH,
    });
  } catch (err) {
    if (err instanceof TomlError) {
      const isDup = /redefine|duplicate|already exists|cannot overwrite/i.test(err.message);
      const cleanMsg = err.message.split('\n')[0] ?? err.message;
      throw new ConfigParseError(
        isDup ? 'DUPLICATE_KEY' : 'INVALID_TOML',
        `Line ${err.line}, column ${err.column}: ${cleanMsg}`,
        err.line,
        err.column,
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigParseError('INVALID_TOML', msg);
  }

  let values = 0;
  let dateCount = 0;

  function convert(node: unknown, depth: number): ConfigValue {
    if (++values > MAX_VALUES) {
      throw new ConfigParseError(
        'VALUE_LIMIT',
        `TOML document exceeds the ${MAX_VALUES.toLocaleString('en-US')} value limit.`,
      );
    }
    if (depth > MAX_DEPTH) {
      throw new ConfigParseError('DEPTH_LIMIT', `TOML nesting exceeds the ${MAX_DEPTH}-level limit.`);
    }
    if (typeof node === 'boolean' || typeof node === 'string') return node;
    if (typeof node === 'bigint') {
      return { kind: 'int', value: node, raw: node.toString() };
    }
    if (typeof node === 'number') {
      const raw = Object.is(node, -0) ? '-0.0' : Number.isFinite(node) ? String(node) : tomlFloatText(node);
      return { kind: 'float', value: node, raw };
    }
    if (node instanceof TomlDate) {
      dateCount++;
      return { kind: 'date', iso: node.toISOString(), tomlDate: node };
    }
    if (Array.isArray(node)) {
      return node.map((item) => convert(item, depth + 1));
    }
    if (node && typeof node === 'object') {
      const map: ConfigMap = new Map();
      for (const key of Object.keys(node)) {
        map.set(key, convert((node as Record<string, unknown>)[key], depth + 1));
      }
      return map;
    }
    return null;
  }

  const root = convert(parsed, 0);
  if (!isConfigMap(root)) {
    throw new ConfigParseError('TOML_ROOT_TABLE_REQUIRED', 'TOML root must be a table.');
  }

  return { value: root, hasComments, dateCount, truncatedFractionalDates, roundedFloats };
}

/** The TOML would be longer than any text the browser can hold, which is far over the output limit. */
export class OutputTooLong extends Error {}
/** The whole message Chrome, Firefox and Safari give for that. */
const TEXT_TOO_LONG = /^(?:invalid string length|allocation size overflow|out of memory)$/i;

/**
 * Serialize a ConfigValue to TOML 1.0 text.
 * Rejects non-table roots, null values (TOML has no null type), and integers outside
 * TOML 1.0's signed 64-bit range [-2^63, 2^63 - 1].
 */
export function stringifyTomlFromConfig(root: ConfigValue): string {
  if (!isConfigMap(root)) {
    const kind =
      root === null
        ? 'null'
        : Array.isArray(root)
          ? 'an array'
          : typeof root === 'string'
            ? 'a string'
            : typeof root === 'boolean'
              ? 'a boolean'
              : 'a scalar value';
    throw new ConfigParseError(
      'TOML_ROOT_TABLE_REQUIRED',
      `TOML requires a single top-level table (object), but the root value is ${kind}. Wrap it in an object (for example, { "items": [...] }) before converting to TOML.`,
    );
  }

  const nullPaths: string[] = [];
  const outOfRangeInts: string[] = [];
  const strings: string[] = [];
  let hasNegZero = false;

  function toPlain(node: ConfigValue, depth: number, path: string): unknown {
    if (depth > MAX_DEPTH) {
      throw new ConfigParseError('DEPTH_LIMIT', `TOML output nesting exceeds the ${MAX_DEPTH}-level limit.`);
    }
    if (node === null) {
      if (nullPaths.length < 5) nullPaths.push(path);
      return null;
    }
    if (typeof node === 'boolean') return node;
    if (typeof node === 'string') {
      strings.push(node);
      return node;
    }
    if (isConfigInt(node)) {
      if (node.value > MAX_TOML_INT64 || node.value < MIN_TOML_INT64) {
        if (outOfRangeInts.length < 5) outOfRangeInts.push(`${path} (${node.value.toString()})`);
      }
      return node.value;
    }
    if (isConfigFloat(node)) {
      if (Object.is(node.value, -0)) hasNegZero = true;
      return node.value;
    }
    if (isConfigDate(node)) return node.tomlDate;
    if (Array.isArray(node)) {
      return node.map((item, idx) => toPlain(item, depth + 1, `${path}[${idx}]`));
    }
    if (isConfigMap(node)) {
      const obj = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of node.entries()) {
        strings.push(k);
        const childPath = /^[A-Za-z0-9_-]+$/.test(k) ? `${path}.${k}` : `${path}[${JSON.stringify(k)}]`;
        Object.defineProperty(obj, k, {
          value: toPlain(v, depth + 1, childPath),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return obj;
    }
    return null;
  }

  function replaceNegZero(node: unknown, sentinel: string): unknown {
    if (typeof node === 'number' && Object.is(node, -0)) return sentinel;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) node[i] = replaceNegZero(node[i], sentinel);
      return node;
    }
    if (node && typeof node === 'object' && !(node instanceof TomlDate)) {
      const rec = node as Record<string, unknown>;
      for (const k of Object.keys(rec)) rec[k] = replaceNegZero(rec[k], sentinel);
    }
    return node;
  }

  const plain = toPlain(root, 0, '$');

  if (nullPaths.length > 0) {
    const extra = nullPaths.length >= 5 ? ' (and possibly more)' : '';
    throw new ConfigParseError(
      'TOML_NULL_UNSUPPORTED',
      `TOML has no null type, so null values cannot be written to TOML. Found null at ${nullPaths.join(', ')}${extra}. Remove or replace null fields before converting to TOML.`,
    );
  }

  if (outOfRangeInts.length > 0) {
    throw new ConfigParseError(
      'TOML_INT64_OUT_OF_RANGE',
      `TOML 1.0 integers must fit in signed 64-bit range (-9,223,372,036,854,775,808 to 9,223,372,036,854,775,807). Out-of-range integer at ${outOfRangeInts.join(', ')}.`,
    );
  }

  let negZeroSentinel: string | null = null;
  if (hasNegZero) {
    let n = 0;
    while (strings.some((s) => s.includes(`DATAOPSKIT_NEG_ZERO_${n}`))) n++;
    negZeroSentinel = `DATAOPSKIT_NEG_ZERO_${n}`;
    replaceNegZero(plain, negZeroSentinel);
  }

  try {
    // ConfigInt values are BigInt (emitted as TOML integers), while ConfigFloat values are JS
    // numbers; numbersAsFloat preserves integral floats (e.g. 1.0 -> 1.0, not integer 1).
    let out = stringify(plain, { maxDepth: MAX_DEPTH, numbersAsFloat: true });
    if (negZeroSentinel !== null) {
      out = out.replaceAll(JSON.stringify(negZeroSentinel), '-0.0');
    }
    return out;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (TEXT_TOO_LONG.test(msg)) throw new OutputTooLong();
    throw new ConfigParseError('TOML_SERIALIZE_ERROR', `Could not write TOML: ${msg}`);
  }
}
