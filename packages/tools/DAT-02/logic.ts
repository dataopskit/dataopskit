import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const MAX_INPUT_BYTES = 4 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const MAX_DEPTH = 128;
export const MAX_NODES = 100_000;
export const TIMEOUT_MS = 5_000;

/**
 * Formatting as you type stops above this size (#6): a large paste would make the worker parse
 * the whole document at every pause in typing. Format JSON still handles up to MAX_INPUT_BYTES.
 */
export const LIVE_MAX_BYTES = 64 * 1024;

/** True when the text is small enough to format as you type (at most LIVE_MAX_BYTES of UTF-8). */
export function liveSized(text: string): boolean {
  // Each UTF-16 code unit is at least one UTF-8 byte, so a long string is over without encoding it.
  return text.length <= LIVE_MAX_BYTES && new TextEncoder().encode(text).byteLength <= LIVE_MAX_BYTES;
}
export interface JsonInput {
  text: string;
}
export interface JsonOptions {
  mode: 'pretty' | 'compact';
  indent: '2' | '4' | 'tab';
  sortKeys: boolean;
}
export interface JsonOutput {
  formatted: string;
  rootType: 'null' | 'array' | 'object' | 'string' | 'number' | 'boolean';
  inputBytes: number;
  outputBytes: number;
  keyCount: number;
  objectCount: number;
  arrayCount: number;
  maxDepth: number;
}
type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
const encoder = new TextEncoder();
const error = (code: string, message: string): ToolResult<JsonOutput> => ({
  ok: false,
  diagnostics: [{ level: 'error', code, message }],
});

/** Native parser positions are UTF-16 offsets. Engines which omit positions get no invented location. */
export function syntaxDiagnostic(text: string, message: string): Diagnostic {
  let offset: number | undefined;
  const position = /\bposition\s+(\d+)/i.exec(message);
  const lineColumn = /\bline\s+(\d+)\s+column\s+(\d+)/i.exec(message);
  if (position) offset = Number(position[1]);
  else if (lineColumn) {
    const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) ?? [];
    const line = Number(lineColumn[1]);
    const col = Number(lineColumn[2]);
    if (line >= 1 && line <= lines.length && col >= 1) {
      offset =
        lines.slice(0, line - 1).reduce((n, s) => n + s.length, 0) + col - 1;
    }
  } else if (/unexpected end|end of (?:JSON )?(?:input|data)/i.test(message))
    offset = text.length;
  let where = '';
  if (offset !== undefined && offset >= 0 && offset <= text.length) {
    const before = text.slice(0, offset).split(/\r\n|\r|\n/);
    where = `Line ${before.length}, column ${before.at(-1)!.length + 1} (UTF-16 offset ${offset}). `;
  }
  return {
    level: 'error',
    code: 'INVALID_JSON',
    message: `${where}${message.slice(0, 240)}`,
  };
}

class OutputLimit extends Error {}
/** Strict JSON.parse semantics, with bounded traversal and emission. No DOM, I/O, or mutation of input. */
export function formatJson(
  input: JsonInput,
  options: JsonOptions,
): ToolResult<JsonOutput> {
  const text = input.text;
  if (text.length > MAX_INPUT_BYTES)
    return error('INPUT_LIMIT', 'Input exceeds 4 MiB of UTF-8 text.');
  const inputBytes = encoder.encode(text).byteLength;
  if (inputBytes > MAX_INPUT_BYTES)
    return error('INPUT_LIMIT', 'Input exceeds 4 MiB of UTF-8 text.');
  if (!text.trim())
    return error('EMPTY_INPUT', 'Paste a JSON value or choose Try a sample.');
  if (
    !['pretty', 'compact'].includes(options.mode) ||
    !['2', '4', 'tab'].includes(options.indent) ||
    typeof options.sortKeys !== 'boolean'
  ) {
    return error(
      'INVALID_OPTIONS',
      'Choose pretty or compact, an indent of 2, 4 or tab, and a boolean sorting option.',
    );
  }
  let value: JsonValue;
  try {
    value = JSON.parse(text) as JsonValue;
  } catch (e) {
    return {
      ok: false,
      diagnostics: [
        syntaxDiagnostic(
          text,
          e instanceof Error ? e.message : 'Invalid JSON.',
        ),
      ],
    };
  }

  const output: JsonOutput = {
    formatted: '',
    rootType:
      value === null
        ? 'null'
        : Array.isArray(value)
          ? 'array'
          : (typeof value as JsonOutput['rootType']),
    inputBytes,
    outputBytes: 0,
    keyCount: 0,
    objectCount: 0,
    arrayCount: 0,
    maxDepth: 0,
  };
  const pending: Array<{ value: JsonValue; parentDepth: number }> = [
    { value, parentDepth: 0 },
  ];
  let nodes = 0;
  let unsafeInteger = false;
  while (pending.length) {
    const next = pending.pop()!;
    if (++nodes > MAX_NODES)
      return error(
        'NODE_LIMIT',
        `The parsed document exceeds ${MAX_NODES.toLocaleString('en-US')} values.`,
      );
    const current = next.value;
    if (typeof current === 'number') {
      if (!Number.isFinite(current))
        return error(
          'NUMBER_RANGE',
          'A JSON number exceeds JavaScript’s finite numeric range. Quote it as text before formatting.',
        );
      if (Number.isInteger(current) && !Number.isSafeInteger(current))
        unsafeInteger = true;
    }
    if (current === null || typeof current !== 'object') continue;
    const depth = next.parentDepth + 1;
    output.maxDepth = Math.max(output.maxDepth, depth);
    if (depth > MAX_DEPTH)
      return error(
        'NESTING_LIMIT',
        `Container nesting exceeds ${MAX_DEPTH} levels.`,
      );
    const children = Array.isArray(current) ? current : Object.values(current);
    if (Array.isArray(current)) output.arrayCount++;
    else {
      output.objectCount++;
      output.keyCount += children.length;
    }
    // Check before adding a wide container to the traversal stack.
    if (nodes + pending.length + children.length > MAX_NODES)
      return error(
        'NODE_LIMIT',
        `The parsed document exceeds ${MAX_NODES.toLocaleString('en-US')} values.`,
      );
    for (const child of children)
      pending.push({ value: child, parentDepth: depth });
  }

  const pretty = options.mode === 'pretty';
  const indent =
    options.indent === 'tab' ? '\t' : ' '.repeat(Number(options.indent));
  const chunks: string[] = [];
  const add = (s: string) => {
    output.outputBytes += encoder.encode(s).byteLength;
    if (output.outputBytes > MAX_OUTPUT_BYTES) throw new OutputLimit();
    chunks.push(s);
  };
  // Depth has already been checked. Emit keys directly so lexical sorting also applies to numeric-looking keys.
  function emit(current: JsonValue, depth: number): void {
    if (current === null || typeof current !== 'object') {
      add(JSON.stringify(current));
      return;
    }
    const array = Array.isArray(current);
    const keys = array ? [] : Object.keys(current);
    if (options.sortKeys) keys.sort();
    const length = array ? current.length : keys.length;
    add(array ? '[' : '{');
    for (let i = 0; i < length; i++) {
      if (i) add(',');
      if (pretty) add('\n' + indent.repeat(depth + 1));
      if (!array) add(JSON.stringify(keys[i]!) + (pretty ? ': ' : ':'));
      emit(array ? current[i]! : current[keys[i]!]!, depth + 1);
    }
    if (pretty && length) add('\n' + indent.repeat(depth));
    add(array ? ']' : '}');
  }
  try {
    emit(value, 0);
  } catch (e) {
    if (e instanceof OutputLimit)
      return error(
        'OUTPUT_LIMIT',
        'Formatted output exceeds 8 MiB. Try compact mode or a smaller document.',
      );
    throw e;
  }
  output.formatted = chunks.join('');
  const diagnostics: Diagnostic[] = [
    {
      level: 'info',
      code: 'JSON_PARSE_SEMANTICS',
      message:
        'JSON.parse semantics: duplicate keys keep the last value. Numbers use JavaScript precision; formatting normalizes numeric and string spellings. Counts describe the parsed value.',
    },
  ];
  if (unsafeInteger)
    diagnostics.push({
      level: 'warning',
      code: 'UNSAFE_INTEGER',
      message:
        'An integer is outside JavaScript’s safe integer range and may already be rounded. Quote exact identifiers or amounts as strings.',
    });
  return { ok: true, output, diagnostics };
}

/**
 * A share link's whole state is capped at 16 KiB (core url-state), so longer text can never be put
 * in a link. This bound also keeps the scan cheap enough to run while typing.
 */
export const SECRET_SCAN_LIMIT = 16 * 1024;
// Substring match on purpose: `access_token`, `clientSecret` and `aws_secret_access_key` must
// match, so harmless names such as `token_count` or `secretName` are flagged too. A needless note
// costs less than a missed credential, and the warning never blocks.
const SECRET_KEY =
  /secret|token|passw(?:or)?d|api[-_. ]?key|authorization|private[-_. ]?key/i;
// Base64url of `{"` is `eyJ`: a header, a payload and a signature (empty for unsigned tokens).
const JWT_SHAPE = /(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]*/;

export interface StringToken {
  /** The quoted string, quotes included. */
  token: string;
  /** True when a colon follows (after any whitespace), so the string is a key. */
  key: boolean;
}

const WHITESPACE = /\s/;

/**
 * Every JSON-style string in the text, and whether a colon makes it a key. A token scan rather
 * than JSON.parse, so it also sees duplicate keys and text that does not parse, both of which a
 * link would carry as is.
 *
 * One pass, linear in the text. A regex with the same meaning retried from every later quote
 * after an unterminated string, which made `"\"\"\"…` quadratic (about 130 ms at 16 KiB, on every
 * keystroke). No string can close after an unterminated one: every later quote is escaped, so the
 * scan stops there. `steps` counts the characters read, for the linearity test.
 */
export function scanStringTokens(text: string, steps?: { count: number }): StringToken[] {
  const tokens: StringToken[] = [];
  let i = 0;
  let read = 0;
  while (i < text.length) {
    const start = text.indexOf('"', i);
    if (start < 0) {
      read += text.length - i;
      break;
    }
    read += start - i + 1;
    let j = start + 1;
    let closed = false;
    while (j < text.length) {
      read++;
      const ch = text.charCodeAt(j);
      if (ch === 0x5c /* \\ */) j += 2;
      else if (ch === 0x22 /* " */) {
        closed = true;
        break;
      } else j++;
    }
    if (!closed) break;
    const end = j + 1;
    let k = end;
    while (k < text.length && WHITESPACE.test(text[k]!)) {
      read++;
      k++;
    }
    const key = text[k] === ':';
    tokens.push({ token: text.slice(start, end), key });
    i = key ? k + 1 : end;
  }
  if (steps) steps.count += read;
  return tokens;
}

export interface SecretHints {
  /**
   * The distinct words matched in key names, lower-cased. Words rather than whole names, so the
   * warning stays short however long the user's keys are.
   */
  words: string[];
  jwt: boolean;
}

/**
 * Heuristic only: looks for secret-like key names at any depth and JWT-shaped text. Returns null
 * when nothing matches or the text is too long to share. It can miss secrets.
 */
export function findSecretHints(text: string): SecretHints | null {
  if (text.length > SECRET_SCAN_LIMIT) return null;
  const words = new Set<string>();
  let jwt = JWT_SHAPE.test(text);
  for (const { token, key } of scanStringTokens(text)) {
    let value = token.slice(1, -1);
    try {
      value = JSON.parse(token) as string;
    } catch {
      // Not a valid JSON string: judge the raw characters.
    }
    if (!key) jwt ||= JWT_SHAPE.test(value);
    else {
      const word = SECRET_KEY.exec(value)?.[0];
      if (word) words.add(word.toLowerCase());
    }
  }
  return words.size || jwt ? { words: [...words], jwt } : null;
}
