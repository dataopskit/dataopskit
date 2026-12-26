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
/** A number exactly as the document writes it: a JavaScript number would round long ones (#218). */
export class NumberText {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}
export type JsonValue =
  null | boolean | string | NumberText | JsonValue[] | Map<string, JsonValue>;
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

/** Thrown by readDocument() when the document is over a limit. */
export class DocumentLimit extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Where a container sits: its own key or index, and the container around it (null for the root). */
interface Place {
  parent: Place | null;
  key: string | number;
}

interface JsonDocument {
  value: JsonValue;
  /** Keys written again in the same object, in document order. `offset` is the later one's. */
  repeated: { key: string; offset: number; object: Place }[];
  /** The first number whose value JavaScript changes when it reads and rewrites it, or null. */
  changed: { text: string; offset: number } | null;
  /** Strings, numbers, literals and brackets. */
  tokens: number;
}

/**
 * A number's digits without leading or trailing zeros, and the power of ten they are scaled by, so
 * that two spellings of one value compare equal: "1.50", "15e-1" and "1.5" are all 15 × 10^-1.
 */
function decimalValue(text: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text)!;
  const fraction = m[3] ?? '';
  const digits = (m[2]! + fraction).replace(/^0+/, '');
  let end = digits.length;
  while (end && digits[end - 1] === '0') end--;
  if (!end) return '0';
  const power = Number(m[4] ?? 0) - fraction.length + (digits.length - end);
  return `${m[1]}${digits.slice(0, end)}e${power}`;
}

/**
 * True when JavaScript's JSON.parse and JSON.stringify give back a different value:
 * 9007199254740993, a 19-digit decimal, or 1e400 (which becomes null). A new spelling of the same
 * value, such as 1.10 to 1.1, doesn't count.
 *
 * This isn't the same as fitting a 64-bit float exactly, because JavaScript writes the shortest
 * digits that read back as the same float. 1152921504606846976 (2^60) fits, but comes back as
 * 1152921504606847000. That second number doesn't fit, but comes back unchanged.
 */
function changesInJavaScript(text: string): boolean {
  // Up to 15 significant digits always survive; only the exponent can then be out of range.
  if (text.length <= 15 && !/[eE]/.test(text)) return false;
  const value = Number(text);
  return !Number.isFinite(value) || decimalValue(String(value)) !== decimalValue(text);
}

/**
 * Reads a document that JSON.parse has already accepted, keeping what JSON.parse drops: each
 * number's own text, the order of number-like keys, and which keys repeat. It relies on the text
 * being valid, so it checks only the size limits. One pass with its own stack, so deep nesting
 * can't overflow the call stack. JSON Flattener (DAT-05) reads with it too.
 */
export function readDocument(text: string, maxNodes = MAX_NODES): JsonDocument {
  const repeated: JsonDocument['repeated'] = [];
  let changed: JsonDocument['changed'] = null;
  const open: Array<{ container: JsonValue[] | Map<string, JsonValue>; key: string; at: Place }> = [];
  let root: JsonValue = null;
  let nodes = 0;
  let tokens = 0;
  let expectKey = false;
  let i = 0;

  const place = (value: JsonValue) => {
    if (++nodes > maxNodes)
      throw new DocumentLimit(
        'NODE_LIMIT',
        `The document exceeds ${maxNodes.toLocaleString('en-US')} values.`,
      );
    const parent = open.at(-1);
    if (!parent) root = value;
    else if (Array.isArray(parent.container)) parent.container.push(value);
    else parent.container.set(parent.key, value);
  };
  const enter = (container: JsonValue[] | Map<string, JsonValue>) => {
    place(container);
    const parent = open.at(-1);
    const key = !parent ? '' : Array.isArray(parent.container) ? parent.container.length - 1 : parent.key;
    open.push({ container, key: '', at: { parent: parent?.at ?? null, key } });
    if (open.length > MAX_DEPTH)
      throw new DocumentLimit(
        'NESTING_LIMIT',
        `Container nesting exceeds ${MAX_DEPTH} levels.`,
      );
    expectKey = !Array.isArray(container);
  };

  while (i < text.length) {
    tokens++;
    const start = i;
    const ch = text[i]!;
    if (ch === '{' || ch === '[') {
      enter(ch === '{' ? new Map() : []);
      i++;
    } else if (ch === '}' || ch === ']') {
      open.pop();
      expectKey = false;
      i++;
    } else if (ch === ',') {
      expectKey = !Array.isArray(open.at(-1)!.container);
      tokens--;
      i++;
    } else if (ch === '"') {
      i++;
      while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      i++;
      const value = JSON.parse(text.slice(start, i)) as string;
      if (expectKey) {
        const parent = open.at(-1)!;
        if ((parent.container as Map<string, JsonValue>).has(value))
          repeated.push({ key: value, offset: start, object: parent.at });
        parent.key = value;
        expectKey = false;
      } else place(value);
    } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      while (i < text.length && /[-+.0-9eE]/.test(text[i]!)) i++;
      const number = text.slice(start, i);
      if (!changed && changesInJavaScript(number)) changed = { text: number, offset: start };
      place(new NumberText(number));
    } else if (ch === 't') {
      place(true);
      i += 4;
    } else if (ch === 'f') {
      place(false);
      i += 5;
    } else if (ch === 'n') {
      place(null);
      i += 4;
    } else {
      tokens--;
      i++; // Whitespace, or the colon after a key.
    }
  }
  return { value: root, repeated, changed, tokens };
}

export type JsonPath = (string | number)[];

/**
 * The keys that repeat an earlier key in the same object, each counted once per object, with the full
 * path of the first `limit` of them and where the repeat is written.
 */
export function repeatsIn(document: JsonDocument, limit: number): { count: number; first: { path: JsonPath; offset: number }[] } {
  const seen = new Map<Place, Set<string>>();
  const first: { path: JsonPath; offset: number }[] = [];
  let count = 0;
  for (const { key, offset, object } of document.repeated) {
    const keys = seen.get(object) ?? new Set();
    if (keys.has(key)) continue;
    seen.set(object, keys.add(key));
    if (++count > limit) continue;
    const path: JsonPath = [key];
    for (let at = object; at.parent; at = at.parent) path.unshift(at.key);
    first.push({ path, offset });
  }
  return { count, first };
}

/** repeatsIn for text that formatJson has already accepted: paths only. */
export function repeatedKeys(text: string, limit: number): { count: number; first: JsonPath[] } {
  const { count, first } = repeatsIn(readDocument(text), limit);
  return { count, first: first.map(({ path }) => path) };
}

/** `x[2].sub`, or `["https://…"]` for a name that isn't a plain word. A root such as `claims` goes in front. */
export function pathText(path: JsonPath, root = ''): string {
  const text = path.map((step) => (typeof step === 'number' ? `[${step}]` : /^[A-Za-z_$][\w$-]*$/.test(step) ? `.${step}` : `[${JSON.stringify(step)}]`)).join('');
  return root ? root + text : text.replace(/^\./, '');
}

/** A longer path loses its middle, so its start and the name at its end stay readable. */
export function shortPath(text: string): string {
  const chars = [...text];
  return chars.length > 60 ? `${chars.slice(0, 35).join('')}…${chars.slice(-24).join('')}` : text;
}

export const lineAt = (text: string, offset: number): number =>
  text.slice(0, offset).split(/\r\n|\r|\n/).length;

const shorten = (text: string, max = 60): string =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/** How many repeated keys the warning names; it counts them all. */
const NAMED_KEYS = 3;

function repeatedKeysMessage(text: string, repeated: JsonDocument['repeated']): string {
  const named = repeated
    .slice(0, NAMED_KEYS)
    .map(({ key, offset }) => `${shorten(JSON.stringify(key))} on line ${lineAt(text, offset)}`)
    .join(', ');
  const more = repeated.length > NAMED_KEYS ? ', …' : '';
  const count = repeated.length.toLocaleString('en-US');
  return `${repeated.length === 1 ? '1 key repeats an earlier key' : `${count} keys repeat an earlier key`} in the same object: ${named}${more}. Only the last value of a repeated key is kept, so the output has fewer values than your text.`;
}

function rootType(value: JsonValue): JsonOutput['rootType'] {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Map) return 'object';
  if (value instanceof NumberText) return 'number';
  return typeof value as 'string' | 'boolean';
}

class OutputLimit extends Error {}
/**
 * Validates with the browser's own strict JSON.parse, then formats from the text itself, so numbers
 * are written exactly as they were read. No DOM, I/O, or mutation of input.
 */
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
  try {
    JSON.parse(text);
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

  let document: JsonDocument;
  try {
    document = readDocument(text);
  } catch (e) {
    if (e instanceof DocumentLimit) return error(e.code, e.message);
    throw e;
  }
  const { value, repeated, changed } = document;

  const output: JsonOutput = {
    formatted: '',
    rootType: rootType(value),
    inputBytes,
    outputBytes: 0,
    keyCount: 0,
    objectCount: 0,
    arrayCount: 0,
    maxDepth: 0,
  };

  const pretty = options.mode === 'pretty';
  const indent =
    options.indent === 'tab' ? '\t' : ' '.repeat(Number(options.indent));
  const chunks: string[] = [];
  const add = (s: string) => {
    output.outputBytes += encoder.encode(s).byteLength;
    if (output.outputBytes > MAX_OUTPUT_BYTES) throw new OutputLimit();
    chunks.push(s);
  };
  // Depth has already been checked. Counts describe what is written, so a repeated key counts once.
  function emit(current: JsonValue, depth: number): void {
    if (current instanceof NumberText) {
      add(current.text);
      return;
    }
    if (current === null || typeof current !== 'object') {
      add(JSON.stringify(current));
      return;
    }
    output.maxDepth = Math.max(output.maxDepth, depth + 1);
    const array = Array.isArray(current);
    const keys = array ? [] : [...current.keys()];
    if (options.sortKeys) keys.sort();
    if (array) output.arrayCount++;
    else {
      output.objectCount++;
      output.keyCount += keys.length;
    }
    const length = array ? current.length : keys.length;
    add(array ? '[' : '{');
    for (let i = 0; i < length; i++) {
      if (i) add(',');
      if (pretty) add('\n' + indent.repeat(depth + 1));
      if (!array) add(JSON.stringify(keys[i]!) + (pretty ? ': ' : ':'));
      emit(array ? current[i]! : current.get(keys[i]!)!, depth + 1);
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
  const diagnostics: Diagnostic[] = [];
  if (repeated.length)
    diagnostics.push({
      level: 'warning',
      code: 'DUPLICATE_KEY',
      message: repeatedKeysMessage(text, repeated),
    });
  if (changed)
    diagnostics.push({
      level: 'warning',
      code: 'NUMBER_ROUND_TRIP',
      message: `Numbers are kept exactly as written here. But if JavaScript reads ${shorten(changed.text, 40)} (line ${lineAt(text, changed.offset)}) and writes it back as JSON, its value changes. Other programs that use 64-bit floats may change it too. Quote exact IDs and amounts as strings.`,
    });
  diagnostics.push({
    level: 'info',
    code: 'FORMATTING',
    message:
      'Numbers and key order are kept as written. String escapes are normalized. Counts describe the formatted document.',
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
