/**
 * JSON import checks for DAT-03 (spec.md, "JSON"). Pure. Parses the text once and infers the
 * schema DuckDB will be given explicitly:
 * - an array of objects, or objects one after another (newline-delimited);
 * - keys unioned in first-seen order at every level; absent fields become NULL;
 * - whole numbers by size, read from the number's own digits, so a big integer never passes
 *   through a JavaScript number: BIGINT in the signed 64-bit range, HUGEINT up to 38 digits (what
 *   Parquet and DDL targets hold as DECIMAL(38,0)), then VARCHAR; a position with any fraction or
 *   exponent is DOUBLE;
 * - strings VARCHAR, booleans BOOLEAN, objects STRUCT, arrays LIST;
 * - incompatible shapes are refused with a diagnostic, never silently dropped;
 * - a number DOUBLE can't hold is never lost without a word (issue #145): one that overflows
 *   (1e400) makes its position VARCHAR, which keeps its digits; one that underflows (1e-400) stays
 *   DOUBLE, because DuckDB reads it as 0 even into VARCHAR. The scan lists both;
 * - a number DOUBLE rounds is listed too (`rounded`). It can't be kept: DuckDB's JSON reader rounds
 *   a long decimal before any column type applies, so VARCHAR and DECIMAL get the rounded value.
 */
import { checkDecoded, isCanonicalInt64 } from './csv.ts';
import { list, scalar, struct, type TypeNode } from './types.ts';

export type JsonShape = 'array' | 'ndjson';

/** The type that holds a whole number exactly, from smallest to largest. */
type IntegerSize = 'BIGINT' | 'HUGEINT' | 'VARCHAR';
const INTEGER_SIZES: readonly IntegerSize[] = ['BIGINT', 'HUGEINT', 'VARCHAR'];

/** The inferred type of one position (a column, a struct field or list items). */
type Inferred =
  | { k: 'unknown' }
  | { k: 'BOOLEAN' }
  // `wide`: the first number of more than 38 digits. `inexact` and `overflow`: the first that DOUBLE
  // would round, or can't hold, in case a fraction joins it later.
  | { k: 'INTEGER'; size: IntegerSize; wide?: string; inexact?: string; overflow?: string }
  // `inexact`: the first number DOUBLE rounds. `inexactDecimal`: the first with a fraction or exponent,
  // which is rounded even when an overflow makes the position VARCHAR.
  | { k: 'DOUBLE'; overflow?: string; underflow?: string; inexact?: string; inexactDecimal?: string }
  | { k: 'VARCHAR' }
  | { k: 'list'; element: Inferred }
  | { k: 'struct'; fields: Map<string, Inferred>; lower: Map<string, string> };

export interface JsonScan {
  ok: true;
  shape: JsonShape;
  /** True when some record spans several lines (DuckDB then reads it as 'unstructured'). */
  multiline: boolean;
  columns: Array<{ name: string; type: TypeNode }>;
  records: number;
  /**
   * Positions holding a number outside its type's range, with the first such number: 'overflow'
   * positions are VARCHAR; 'underflow' ones stay DOUBLE and hold 0 for that number; 'wide' ones are
   * VARCHAR because a whole number there has more than 38 digits.
   */
  outOfRange: Array<{ path: string; value: string; kind: 'overflow' | 'underflow' | 'wide' }>;
  /** Positions where DuckDB rounds a number, with the first such number as written. */
  rounded: Array<{ path: string; value: string }>;
}

export interface JsonProblem {
  ok: false;
  code: 'INVALID_FORMAT' | 'INCOMPATIBLE_TYPES';
  message: string;
  /** The record (1-based) and the field path where the problem is. */
  record?: number;
  path?: string;
}

const MAX_DEPTH = 64;
/** The longest whole number kept as HUGEINT: DECIMAL(38,0) holds it, so Parquet and DDL do too. */
const MAX_INTEGER_DIGITS = 38;
/** The smallest double with full precision. */
const MIN_NORMAL = 2.2250738585072014e-308;

class JsonError extends Error {
  constructor(
    readonly code: JsonProblem['code'],
    message: string,
    readonly path?: string,
  ) {
    super(message);
  }
}

const describe = (t: Inferred): string =>
  t.k === 'list' ? 'an array' : t.k === 'struct' ? 'an object' : t.k === 'VARCHAR' ? 'text' : t.k === 'BOOLEAN' ? 'a boolean' : 'a number';

type Numeric = Extract<Inferred, { k: 'INTEGER' | 'DOUBLE' }>;

/** Adds another number's facts to a DOUBLE position, keeping the first value found for each. */
function joinDouble(into: Extract<Inferred, { k: 'DOUBLE' }>, next: Numeric): Inferred {
  into.overflow ??= next.overflow;
  into.inexact ??= next.inexact;
  if (next.k === 'DOUBLE') {
    into.underflow ??= next.underflow;
    into.inexactDecimal ??= next.inexactDecimal;
  }
  return into;
}

function merge(into: Inferred, next: Inferred, path: string): Inferred {
  if (next.k === 'unknown') return into;
  if (into.k === 'unknown') return next;
  if (into.k === next.k) {
    if (into.k === 'list' && next.k === 'list') {
      into.element = merge(into.element, next.element, `${path}[]`);
      return into;
    }
    if (into.k === 'struct' && next.k === 'struct') {
      for (const [key, type] of next.fields) addField(into, key, type, path);
      return into;
    }
    if (into.k === 'INTEGER' && next.k === 'INTEGER') {
      if (INTEGER_SIZES.indexOf(next.size) > INTEGER_SIZES.indexOf(into.size)) into.size = next.size;
      into.wide ??= next.wide;
      into.inexact ??= next.inexact;
      into.overflow ??= next.overflow;
    }
    if (into.k === 'DOUBLE' && next.k === 'DOUBLE') joinDouble(into, next);
    return into;
  }
  if (into.k === 'INTEGER' && next.k === 'DOUBLE') {
    return { ...next, overflow: into.overflow ?? next.overflow, inexact: into.inexact ?? next.inexact };
  }
  if (into.k === 'DOUBLE' && next.k === 'INTEGER') return joinDouble(into, next);
  throw new JsonError(
    'INCOMPATIBLE_TYPES',
    `"${path || 'record'}" is ${describe(into)} in one record and ${describe(next)} in another.`,
    path,
  );
}

function addField(target: Extract<Inferred, { k: 'struct' }>, key: string, type: Inferred, path: string): void {
  const fieldPath = path ? `${path}.${key}` : key;
  const existing = target.fields.get(key);
  if (existing) {
    target.fields.set(key, merge(existing, type, fieldPath));
    return;
  }
  const clash = target.lower.get(key.toLowerCase());
  if (clash !== undefined) {
    throw new JsonError(
      'INVALID_FORMAT',
      `Keys "${clash}" and "${key}"${path ? ` in "${path}"` : ''} differ only in case. DuckDB can't keep both as columns.`,
      fieldPath,
    );
  }
  target.fields.set(key, type);
  target.lower.set(key.toLowerCase(), key);
}

class Parser {
  pos = 0;
  constructor(private readonly text: string) {}

  space(): void {
    const t = this.text;
    while (this.pos < t.length) {
      const c = t.charCodeAt(this.pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) this.pos += 1;
      else break;
    }
  }

  error(message: string): never {
    throw new JsonError('INVALID_FORMAT', `${message} (at character ${this.pos + 1}).`);
  }

  string(): string {
    const t = this.text;
    this.pos += 1; // opening quote
    let out = '';
    let chunk = this.pos;
    for (;;) {
      if (this.pos >= t.length) this.error('A string is never closed');
      const c = t.charCodeAt(this.pos);
      if (c === 34) {
        out += t.slice(chunk, this.pos);
        this.pos += 1;
        return out;
      }
      if (c < 0x20) this.error('A string contains an unescaped control character');
      if (c === 92) {
        out += t.slice(chunk, this.pos);
        const e = t[this.pos + 1];
        const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (e !== undefined && e in simple) {
          out += simple[e];
          this.pos += 2;
        } else if (e === 'u') {
          const hex = t.slice(this.pos + 2, this.pos + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) this.error('A string has an invalid \\u escape');
          out += String.fromCharCode(parseInt(hex, 16));
          this.pos += 6;
        } else this.error('A string has an invalid escape');
        chunk = this.pos;
        continue;
      }
      this.pos += 1;
    }
  }

  number(): Inferred {
    const m = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/y;
    m.lastIndex = this.pos;
    const match = m.exec(this.text);
    if (!match) this.error('Invalid number');
    this.pos += match[0].length;
    const literal = match[0];
    if (match[1] === undefined && match[2] === undefined) {
      // Up to 15 digits: always exact in DOUBLE, so nothing more to remember.
      if (literal.length <= 15) return { k: 'INTEGER', size: 'BIGINT' };
      const digits = literal.length - (literal[0] === '-' ? 1 : 0);
      const size = digits <= 19 && isCanonicalInt64(literal) ? 'BIGINT' : digits <= MAX_INTEGER_DIGITS ? 'HUGEINT' : 'VARCHAR';
      const found: Extract<Inferred, { k: 'INTEGER' }> = { k: 'INTEGER', size };
      if (size === 'VARCHAR') found.wide = literal;
      if (doubleRange(literal) === 'overflow') found.overflow = literal;
      else if (!exactInDouble(literal)) found.inexact = literal;
      return found;
    }
    const range = doubleRange(literal);
    if (range !== 'ok') return { k: 'DOUBLE', [range]: literal };
    return exactInDouble(literal) ? { k: 'DOUBLE' } : { k: 'DOUBLE', inexact: literal, inexactDecimal: literal };
  }

  literal(word: string, type: Inferred): Inferred {
    if (!this.text.startsWith(word, this.pos)) this.error('Unexpected text');
    this.pos += word.length;
    return type;
  }

  value(path: string, depth: number): Inferred {
    if (depth > MAX_DEPTH) this.error(`Values are nested more than ${MAX_DEPTH} levels deep`);
    this.space();
    const c = this.text[this.pos];
    if (c === '{') return this.object(path, depth);
    if (c === '[') return this.array(path, depth);
    if (c === '"') {
      this.string();
      return { k: 'VARCHAR' };
    }
    if (c === 't') return this.literal('true', { k: 'BOOLEAN' });
    if (c === 'f') return this.literal('false', { k: 'BOOLEAN' });
    if (c === 'n') return this.literal('null', { k: 'unknown' });
    if (c === '-' || (c !== undefined && c >= '0' && c <= '9')) return this.number();
    if (c === undefined) this.error('The JSON ends early');
    return this.error('Unexpected character');
  }

  object(path: string, depth: number): Extract<Inferred, { k: 'struct' }> {
    this.pos += 1;
    const result: Extract<Inferred, { k: 'struct' }> = { k: 'struct', fields: new Map(), lower: new Map() };
    const seen = new Set<string>();
    this.space();
    if (this.text[this.pos] === '}') {
      this.pos += 1;
      return result;
    }
    for (;;) {
      this.space();
      if (this.text[this.pos] !== '"') this.error('Expected a key in quotes');
      const key = this.string();
      if (key.includes('\0')) {
        const safePath = (path ? `${path}.${key}` : key).replaceAll('\0', '\\u0000');
        throw new JsonError(
          'INVALID_FORMAT',
          `The key "${safePath}" contains a NUL (\\u0000) character, which SQL column and field names cannot hold. Remove the NUL character and open the file again.`,
          safePath,
        );
      }
      const fieldPath = path ? `${path}.${key}` : key;
      if (seen.has(key)) throw new JsonError('INVALID_FORMAT', `The key "${fieldPath}" appears twice in one object.`, fieldPath);
      seen.add(key);
      this.space();
      if (this.text[this.pos] !== ':') this.error('Expected ":" after a key');
      this.pos += 1;
      addField(result, key, this.value(fieldPath, depth + 1), path);
      this.space();
      const c = this.text[this.pos];
      this.pos += 1;
      if (c === '}') return result;
      if (c !== ',') {
        this.pos -= 1;
        this.error('Expected "," or "}" in an object');
      }
    }
  }

  array(path: string, depth: number): Inferred {
    this.pos += 1;
    let element: Inferred = { k: 'unknown' };
    this.space();
    if (this.text[this.pos] === ']') {
      this.pos += 1;
      return { k: 'list', element };
    }
    for (;;) {
      element = merge(element, this.value(`${path}[]`, depth + 1), `${path}[]`);
      this.space();
      const c = this.text[this.pos];
      this.pos += 1;
      if (c === ']') return { k: 'list', element };
      if (c !== ',') {
        this.pos -= 1;
        this.error('Expected "," or "]" in an array');
      }
    }
  }
}

/**
 * Whether a JSON number fits a DOUBLE: 'overflow' past ±1.8e308 (DuckDB reads NULL), 'underflow'
 * when a non-zero number rounds to 0 (DuckDB reads 0). Subnormals such as 1e-310 are kept.
 */
export function doubleRange(literal: string): 'ok' | 'overflow' | 'underflow' {
  const value = Number(literal);
  if (!Number.isFinite(value)) return 'overflow';
  const mantissa = literal.split(/[eE]/)[0]!;
  return value === 0 && /[1-9]/.test(mantissa) ? 'underflow' : 'ok';
}

/** The significant digits of a number, without sign, point, exponent, or zeros at either end. */
const significant = (literal: string): string =>
  literal
    .split(/[eE]/)[0]!
    .replace(/[-.]/g, '')
    .replace(/^0+/, '')
    .replace(/0+$/, '');

/**
 * Whether DOUBLE keeps a number (one `doubleRange` calls 'ok') as written: the stored value, written
 * with as many digits, gives the same digits back. So 0.1 and 3.141592653589793 are kept, as is any
 * number a program wrote from a double, but 9007199254740993 and 1234567890123456.78 are not.
 */
export function exactInDouble(literal: string): boolean {
  // At most 15 digits always survive, except below the normal range (1e-310). Most numbers stop here.
  if (literal.length <= 15 && !/e/i.test(literal)) return true;
  const value = Number(literal);
  if (/^-?[0-9]+$/.test(literal)) return Number.isSafeInteger(value) || BigInt(value) === BigInt(literal);
  // The shortest form of a double (JavaScript, Python) or its 17 digits (C's %.17g): what programs write.
  if (value === 0 || String(value) === literal || value.toPrecision(17) === literal) return true;
  const digits = significant(literal);
  if (digits.length <= 15 && Math.abs(value) >= MIN_NORMAL) return true;
  // toPrecision takes at most 100 digits. A longer number counts as rounded.
  return digits.length <= 100 && significant(value.toPrecision(digits.length)) === digits;
}

/** Every position holding a number that is out of range or rounded, in schema order. */
function collectNumbers(t: Inferred, path: string, out: Pick<JsonScan, 'outOfRange' | 'rounded'>): void {
  if (t.k === 'INTEGER') {
    if (t.wide !== undefined) out.outOfRange.push({ path, value: t.wide, kind: 'wide' });
  } else if (t.k === 'DOUBLE') {
    if (t.overflow !== undefined) out.outOfRange.push({ path, value: t.overflow, kind: 'overflow' });
    else if (t.underflow !== undefined) out.outOfRange.push({ path, value: t.underflow, kind: 'underflow' });
    // As text (an overflow) whole numbers keep their digits; long decimals are still rounded.
    const lost = t.overflow === undefined ? t.inexact : t.inexactDecimal;
    if (lost !== undefined) out.rounded.push({ path, value: lost });
  } else if (t.k === 'list') collectNumbers(t.element, `${path}[]`, out);
  else if (t.k === 'struct') for (const [key, type] of t.fields) collectNumbers(type, path ? `${path}.${key}` : key, out);
}

function toTypeNode(t: Inferred): TypeNode {
  switch (t.k) {
    case 'unknown':
    case 'VARCHAR':
      return scalar('VARCHAR');
    case 'DOUBLE':
      return scalar(t.overflow === undefined ? 'DOUBLE' : 'VARCHAR');
    case 'INTEGER':
      return scalar(t.size);
    case 'BOOLEAN':
      return scalar(t.k);
    case 'list':
      return list(toTypeNode(t.element));
    case 'struct':
      // An object that never has a key has nothing to type; keep it as JSON text.
      if (t.fields.size === 0) return scalar('VARCHAR');
      return struct([...t.fields].map(([name, type]) => ({ name, type: toTypeNode(type) })));
  }
}

function decode(bytes: Uint8Array): string | null {
  try {
    return checkDecoded(new TextDecoder('utf-8', { fatal: true }).decode(bytes), bytes.length);
  } catch (failure) {
    // Only invalid UTF-8 (a TypeError) is the file's fault; see csv.ts decodeUtf8.
    if (failure instanceof TypeError) return null;
    throw failure;
  }
}

/** Scans a JSON array of objects or a stream of objects (NDJSON). */
export function scanJson(bytes: Uint8Array): JsonScan | JsonProblem {
  const text = decode(bytes);
  if (text === null) return { ok: false, code: 'INVALID_FORMAT', message: 'The file is not valid UTF-8 text.' };
  const parser = new Parser(text);
  const columns: Extract<Inferred, { k: 'struct' }> = { k: 'struct', fields: new Map(), lower: new Map() };
  let records = 0;
  let multiline = false;
  parser.space();
  const shape: JsonShape = text[parser.pos] === '[' ? 'array' : 'ndjson';

  const record = () => {
    parser.space();
    if (text[parser.pos] !== '{') {
      throw new JsonError('INVALID_FORMAT', `Record ${records + 1} is not an object. Each record must be a JSON object.`);
    }
    const start = parser.pos;
    const obj = parser.object('', 1);
    if (!multiline && /[\n\r]/.test(text.slice(start, parser.pos))) multiline = true;
    for (const [key, type] of obj.fields) addField(columns, key, type, '');
    records += 1;
  };

  try {
    if (shape === 'array') {
      parser.pos += 1;
      parser.space();
      if (text[parser.pos] === ']') parser.pos += 1;
      else {
        for (;;) {
          record();
          parser.space();
          const c = text[parser.pos];
          parser.pos += 1;
          if (c === ']') break;
          if (c !== ',') {
            parser.pos -= 1;
            parser.error('Expected "," or "]" between records');
          }
        }
      }
      parser.space();
      if (parser.pos < text.length) parser.error('There is more text after the closing "]"');
    } else {
      parser.space();
      while (parser.pos < text.length) {
        const lineStart = text.lastIndexOf('\n', parser.pos - 1);
        // Each record starts on its own line.
        if (records > 0 && !/^[ \t\r]*$/.test(text.slice(lineStart + 1, parser.pos))) {
          parser.error('Each record must start on a new line');
        }
        record();
        parser.space();
      }
    }
  } catch (error) {
    if (error instanceof JsonError) {
      return {
        ok: false,
        code: error.code,
        message: error.message,
        record: records + 1,
        ...(error.path ? { path: error.path } : {}),
      };
    }
    throw error;
  }

  if (columns.fields.size === 0) {
    return {
      ok: false,
      code: 'INVALID_FORMAT',
      message: records === 0 ? 'The file has no records, so there are no columns to show.' : 'The records have no keys, so there are no columns to show.',
    };
  }
  const numbers: Pick<JsonScan, 'outOfRange' | 'rounded'> = { outOfRange: [], rounded: [] };
  collectNumbers(columns, '', numbers);
  return {
    ok: true,
    shape,
    multiline,
    columns: [...columns.fields].map(([name, type]) => ({ name, type: toTypeNode(type) })),
    records,
    ...numbers,
  };
}
