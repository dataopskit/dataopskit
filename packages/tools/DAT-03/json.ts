/**
 * JSON import checks for DAT-03 (spec.md, "JSON"). Pure. Parses the text once and infers the
 * schema DuckDB will be given explicitly:
 * - an array of objects, or objects one after another (newline-delimited);
 * - keys unioned in first-seen order at every level; absent fields become NULL;
 * - integers by the same signed 64-bit range as CSV, read from the number's own digits, so a
 *   big integer never passes through a JavaScript number; other numbers are DOUBLE;
 * - strings VARCHAR, booleans BOOLEAN, objects STRUCT, arrays LIST;
 * - incompatible shapes are refused with a diagnostic, never silently dropped;
 * - a number DOUBLE can't hold is never lost without a word (issue #145): one that overflows
 *   (1e400) makes its position VARCHAR, which keeps its digits; one that underflows (1e-400) stays
 *   DOUBLE, because DuckDB reads it as 0 even into VARCHAR. The scan lists both.
 */
import { checkDecoded, isCanonicalInt64 } from './csv.ts';
import { list, scalar, struct, type TypeNode } from './types.ts';

export type JsonShape = 'array' | 'ndjson';

/** The inferred type of one position (a column, a struct field or list items). */
type Inferred =
  | { k: 'unknown' }
  | { k: 'BOOLEAN' }
  | { k: 'BIGINT' }
  | { k: 'DOUBLE'; overflow?: string; underflow?: string }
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
   * Positions holding a number outside DOUBLE's range, with the first such number: 'overflow'
   * positions are VARCHAR; 'underflow' ones stay DOUBLE and hold 0 for that number.
   */
  outOfRange: Array<{ path: string; value: string; kind: 'overflow' | 'underflow' }>;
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
    if (into.k === 'DOUBLE' && next.k === 'DOUBLE') {
      into.overflow ??= next.overflow;
      into.underflow ??= next.underflow;
    }
    return into;
  }
  if (into.k === 'BIGINT' && next.k === 'DOUBLE') return next;
  if (into.k === 'DOUBLE' && next.k === 'BIGINT') return into;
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
    const integer = match[1] === undefined && match[2] === undefined;
    if (integer && (isCanonicalInt64(match[0]) || match[0] === '-0')) return { k: 'BIGINT' };
    const range = doubleRange(match[0]);
    return range === 'ok' ? { k: 'DOUBLE' } : { k: 'DOUBLE', [range]: match[0] };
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

/** Every position holding an out-of-range number, in schema order. */
function collectOutOfRange(t: Inferred, path: string, out: JsonScan['outOfRange']): void {
  if (t.k === 'DOUBLE' && t.overflow !== undefined) out.push({ path, value: t.overflow, kind: 'overflow' });
  else if (t.k === 'DOUBLE' && t.underflow !== undefined) out.push({ path, value: t.underflow, kind: 'underflow' });
  else if (t.k === 'list') collectOutOfRange(t.element, `${path}[]`, out);
  else if (t.k === 'struct') for (const [key, type] of t.fields) collectOutOfRange(type, path ? `${path}.${key}` : key, out);
}

function toTypeNode(t: Inferred): TypeNode {
  switch (t.k) {
    case 'unknown':
    case 'VARCHAR':
      return scalar('VARCHAR');
    case 'DOUBLE':
      return scalar(t.overflow === undefined ? 'DOUBLE' : 'VARCHAR');
    case 'BOOLEAN':
    case 'BIGINT':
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
  const outOfRange: JsonScan['outOfRange'] = [];
  collectOutOfRange(columns, '', outOfRange);
  return {
    ok: true,
    shape,
    multiline,
    columns: [...columns.fields].map(([name, type]) => ({ name, type: toTypeNode(type) })),
    records,
    outOfRange,
  };
}
