/**
 * Strict RFC 8259 JSON parser and serializer that preserves exact arbitrary-precision
 * integers (avoiding IEEE-754 rounding above 2^53), preserves key order via Map
 * (keeping "__proto__" harmless), and rejects duplicate object keys with line/column.
 * Pure TypeScript, no DOM.
 */
import {
  ConfigParseError,
  isConfigDate,
  isConfigFloat,
  isConfigInt,
  isConfigMap,
  MAX_DEPTH,
  MAX_SAFE_BIGINT,
  MAX_VALUES,
  MIN_SAFE_BIGINT,
  type ConfigMap,
  type ConfigValue,
} from '@dataopskit/config-io/types';

const NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const INT_RE = /^-?(?:0|[1-9]\d*)$/;
const ESCAPES: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

export interface JsonSerializeReport {
  text: string;
  largeIntegers: string[];
  tomlDatesConverted: number;
}

export function parseExactJson(rawText: string): ConfigValue {
  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  let at = 0;
  let values = 0;

  const position = (offset: number): { line: number; column: number } => {
    let line = 1;
    let col = 1;
    const limit = Math.min(offset, text.length);
    for (let i = 0; i < limit; i++) {
      const code = text.charCodeAt(i);
      if (code === 10) {
        line++;
        col = 1;
      } else if (code === 13) {
        if (text.charCodeAt(i + 1) === 10) i++;
        line++;
        col = 1;
      } else {
        col++;
      }
    }
    return { line, column: col };
  };

  function fail(code: string, message: string, offset = at): never {
    const { line, column } = position(offset);
    throw new ConfigParseError(code, `Line ${line}, column ${column}: ${message}`, line, column);
  }

  const space = () => {
    while (at < text.length) {
      const code = text.charCodeAt(at);
      if (code === 32 || code === 10 || code === 13 || code === 9) at++;
      else break;
    }
  };

  const unexpected = (offset = at): never => {
    if (offset >= text.length) fail('INVALID_JSON', 'unexpected end of JSON input.', offset);
    const cp = text.codePointAt(offset)!;
    fail('INVALID_JSON', `unexpected token ${JSON.stringify(String.fromCodePoint(cp))}.`, offset);
  };

  function readString(): string {
    const start = at++;
    let out = '';
    let from = at;
    for (;;) {
      if (at >= text.length) fail('INVALID_JSON', 'unterminated string.', start);
      const code = text.charCodeAt(at);
      if (code === 34) {
        out += text.slice(from, at++);
        return out;
      }
      if (code < 32) {
        fail('INVALID_JSON', 'unescaped control character or newline inside string.');
      }
      if (code !== 92) {
        at++;
        continue;
      }
      out += text.slice(from, at);
      const esc = text[at + 1] ?? '';
      if (esc === 'u') {
        const hex = text.slice(at + 2, at + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          fail('INVALID_JSON', 'a \\u escape requires four hexadecimal digits.');
        }
        out += String.fromCharCode(parseInt(hex, 16));
        at += 6;
      } else if (Object.hasOwn(ESCAPES, esc)) {
        out += ESCAPES[esc]!;
        at += 2;
      } else {
        fail('INVALID_JSON', `invalid escape sequence "\\${esc}".`);
      }
      from = at;
    }
  }

  function readValue(depth: number): ConfigValue {
    if (++values > MAX_VALUES) {
      fail('VALUE_LIMIT', `input exceeds the ${MAX_VALUES.toLocaleString('en-US')} value limit.`);
    }
    const ch = text[at];
    if (ch === '"') return readString();
    if (ch === '[' || ch === '{') {
      if (depth >= MAX_DEPTH) {
        fail('DEPTH_LIMIT', `nesting exceeds the ${MAX_DEPTH}-level limit.`);
      }
      at++;
      space();
      if (ch === '[') {
        const list: ConfigValue[] = [];
        if (text[at] === ']') {
          at++;
          return list;
        }
        for (;;) {
          space();
          list.push(readValue(depth + 1));
          space();
          if (text[at] === ']') {
            at++;
            return list;
          }
          if (text[at] !== ',') unexpected();
          at++;
        }
      }
      const map: ConfigMap = new Map();
      if (text[at] === '}') {
        at++;
        return map;
      }
      for (;;) {
        space();
        const keyOffset = at;
        if (text[at] !== '"') unexpected();
        const key = readString();
        if (map.has(key)) {
          fail('DUPLICATE_KEY', `duplicate JSON key ${JSON.stringify(key)}.`, keyOffset);
        }
        space();
        if (text[at] !== ':') unexpected();
        at++;
        space();
        map.set(key, readValue(depth + 1));
        space();
        if (text[at] === '}') {
          at++;
          return map;
        }
        if (text[at] !== ',') unexpected();
        at++;
      }
    }
    if (ch === 't' && text.startsWith('true', at)) {
      at += 4;
      return true;
    }
    if (ch === 'f' && text.startsWith('false', at)) {
      at += 5;
      return false;
    }
    if (ch === 'n' && text.startsWith('null', at)) {
      at += 4;
      return null;
    }
    const numOffset = at;
    NUMBER_RE.lastIndex = at;
    const match = NUMBER_RE.exec(text);
    if (!match) return unexpected();
    const raw = match[0];
    at = NUMBER_RE.lastIndex;
    // Reject leading zero followed by digits (e.g. 01) or trailing invalid chars like 123abc.
    const next = text[at];
    if (next && /[0-9a-zA-Z_.$]/.test(next)) {
      fail('INVALID_JSON', `invalid number token starting with "${raw}${next}".`, numOffset);
    }
    if (INT_RE.test(raw) && raw !== '-0') {
      return { kind: 'int', value: BigInt(raw), raw };
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      fail('INVALID_JSON', `number "${raw}" overflows IEEE-754 floating-point range.`, numOffset);
    }
    return { kind: 'float', value: parsed, raw };
  }

  space();
  if (at >= text.length) {
    fail('EMPTY_INPUT', 'JSON input is empty.');
  }
  const root = readValue(0);
  space();
  if (at < text.length) {
    fail('INVALID_JSON', `unexpected trailing content starting with ${JSON.stringify(text[at])}.`);
  }
  return root;
}

export function stringifyExactJson(value: ConfigValue, indentSpaces: 2 | 4): JsonSerializeReport {
  const padUnit = ' '.repeat(indentSpaces);
  const largeIntegers: string[] = [];
  const seenLarge = new Set<string>();
  let tomlDatesConverted = 0;

  function render(node: ConfigValue, depth: number, path: string): string {
    if (node === null) return 'null';
    if (typeof node === 'boolean') return node ? 'true' : 'false';
    if (typeof node === 'string') return JSON.stringify(node);
    if (isConfigInt(node)) {
      const s = node.value.toString();
      if (node.value > MAX_SAFE_BIGINT || node.value < MIN_SAFE_BIGINT) {
        if (!seenLarge.has(s) && largeIntegers.length < 5) {
          seenLarge.add(s);
          largeIntegers.push(s);
        }
      }
      return s;
    }
    if (isConfigFloat(node)) {
      if (!Number.isFinite(node.value)) {
        throw new ConfigParseError(
          'JSON_NON_FINITE_NUMBER',
          `Cannot write non-finite number (${node.raw}) at ${path} to JSON: RFC 8259 JSON does not support NaN or Infinity.`,
        );
      }
      if (Object.is(node.value, -0)) return '-0.0';
      if (Number.isInteger(node.value)) {
        const s = String(node.value);
        return s.includes('e') || s.includes('E') ? s : `${s}.0`;
      }
      return String(node.value);
    }
    if (isConfigDate(node)) {
      tomlDatesConverted++;
      return JSON.stringify(node.iso);
    }
    if (Array.isArray(node)) {
      if (node.length === 0) return '[]';
      const innerIndent = padUnit.repeat(depth + 1);
      const outerIndent = padUnit.repeat(depth);
      const parts = node.map((item, idx) => `${innerIndent}${render(item, depth + 1, `${path}[${idx}]`)}`);
      return `[\n${parts.join(',\n')}\n${outerIndent}]`;
    }
    if (isConfigMap(node)) {
      if (node.size === 0) return '{}';
      const innerIndent = padUnit.repeat(depth + 1);
      const outerIndent = padUnit.repeat(depth);
      const parts: string[] = [];
      for (const [key, val] of node.entries()) {
        const childPath = `${path}.${key}`;
        parts.push(`${innerIndent}${JSON.stringify(key)}: ${render(val, depth + 1, childPath)}`);
      }
      return `{\n${parts.join(',\n')}\n${outerIndent}}`;
    }
    throw new ConfigParseError('SERIALIZE_ERROR', `Unsupported value at ${path}.`);
  }

  return {
    text: `${render(value, 0, '$')}\n`,
    largeIntegers,
    tomlDatesConverted,
  };
}
