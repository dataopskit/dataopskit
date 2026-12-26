/**
 * Reads pasted API responses: JSON documents one after another, each optionally after the HTTP
 * status line and headers that `curl -i` prints, or after a `---` line. Pure TypeScript, no DOM.
 *
 * It has its own JSON reader because JSON.parse can't say where one document ends and the next
 * starts, and rounds large numbers: two different 19-digit IDs would look like duplicates.
 */

/** A number as it was written, so large IDs and trailing zeros survive. */
export class JsonNumber {
  constructor(readonly raw: string) {}
}
/** A Map keeps keys such as "__proto__" and "10" harmless and in the order they were written. */
export type JsonObject = Map<string, Json>;
export type Json = string | boolean | null | JsonNumber | Json[] | JsonObject;

export interface RawPage {
  /** The text after `---`, such as a file name. */
  label: string | null;
  /** The HTTP status, when the status line was pasted too. */
  status: number | null;
  /** Header names are lower-case. A repeated header keeps every value, in order. */
  headers: [name: string, value: string][];
  /** Undefined for an HTTP response with no body. */
  body: Json | undefined;
}

export class ReadError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

export const MAX_DEPTH = 128;
export const MAX_VALUES = 500_000;
export const MAX_PAGES = 500;

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
/** Between documents. A byte order mark can start a file that was saved on Windows. */
const GAP = /[ \t\r\n\uFEFF]*/y;
const SEPARATOR = /---+[ \t]*([^\r\n]*)/y;
const STATUS = /HTTP\/\d(?:\.\d)?[ \t]+(\d{3})([^\r\n]*)(?:\r\n|\n|\r|$)/y;
const HEADER = /([A-Za-z0-9!#$%&'*+.^_`|~-]+):[ \t]*([^\r\n]*)(?:\r\n|\n|\r|$)/y;
const ESCAPES: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

export function readPages(text: string): RawPage[] {
  let at = 0;
  let values = 0;
  const pages: RawPage[] = [];

  const match = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found) at = pattern.lastIndex;
    return found;
  };
  const space = () => {
    for (let code = text.charCodeAt(at); code === 32 || code === 10 || code === 13 || code === 9; code = text.charCodeAt(at)) at++;
  };
  const position = (offset: number) => {
    const before = text.slice(0, offset).split(/\r\n|\n|\r/);
    return { line: before.length, column: before.at(-1)!.length + 1 };
  };
  function fail(what: string, offset = at): never {
    const { line, column } = position(offset);
    const status = pending.status === null ? '' : ` It came with HTTP ${pending.status}: check that the body is JSON, not an error page.`;
    throw new ReadError('INVALID_JSON', `Page ${pages.length + 1} is not valid JSON at line ${line}, column ${column}: ${what}.${status}`);
  }
  const unexpected = () => fail(at >= text.length ? 'the text ends too early' : `unexpected ${JSON.stringify(String.fromCodePoint(text.codePointAt(at)!))}`);

  function string(): string {
    const start = at++;
    let out = '';
    let from = at;
    for (;;) {
      const code = text.charCodeAt(at);
      if (at >= text.length) fail('a string is not closed', start);
      if (code === 34) {
        out += text.slice(from, at++);
        return out;
      }
      if (code < 32) fail('a string holds a line break or control character');
      if (code !== 92) {
        at++;
        continue;
      }
      out += text.slice(from, at);
      const escape = text[at + 1] ?? '';
      if (escape === 'u') {
        const hex = text.slice(at + 2, at + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('a \\u escape needs four hex digits');
        out += String.fromCharCode(parseInt(hex, 16));
        at += 6;
      } else {
        if (!Object.hasOwn(ESCAPES, escape)) fail('an unknown \\ escape');
        out += ESCAPES[escape]!;
        at += 2;
      }
      from = at;
    }
  }

  function value(depth: number): Json {
    if (++values > MAX_VALUES) throw new ReadError('VALUE_LIMIT', `The input holds more than ${MAX_VALUES.toLocaleString('en-US')} JSON values. Paste fewer pages.`);
    const char = text[at];
    if (char === '"') return string();
    if (char === '{' || char === '[') {
      if (depth >= MAX_DEPTH) throw new ReadError('DEPTH_LIMIT', `Page ${pages.length + 1} nests more than ${MAX_DEPTH} levels deep.`);
      at++;
      space();
      if (char === '[') {
        const list: Json[] = [];
        if (text[at] === ']') return at++, list;
        for (;;) {
          space();
          list.push(value(depth + 1));
          space();
          if (text[at] === ']') return at++, list;
          if (text[at] !== ',') unexpected();
          at++;
        }
      }
      const object: JsonObject = new Map();
      if (text[at] === '}') return at++, object;
      for (;;) {
        space();
        if (text[at] !== '"') unexpected();
        const key = string();
        space();
        if (text[at] !== ':') unexpected();
        at++;
        space();
        object.set(key, value(depth + 1));
        space();
        if (text[at] === '}') return at++, object;
        if (text[at] !== ',') unexpected();
        at++;
      }
    }
    if (char === 't' && text.startsWith('true', at)) return (at += 4), true;
    if (char === 'f' && text.startsWith('false', at)) return (at += 5), false;
    if (char === 'n' && text.startsWith('null', at)) return (at += 4), null;
    const number = match(NUMBER);
    if (!number) unexpected();
    return new JsonNumber(number![0]);
  }

  type Pending = Pick<RawPage, 'label' | 'status' | 'headers'>;
  let pending: Pending = { label: null, status: null, headers: [] };
  function push(body: Json | undefined) {
    if (pages.length === MAX_PAGES) {
      throw new ReadError('PAGE_LIMIT', `More than ${MAX_PAGES} JSON documents. Each one is read as a page: if this is NDJSON with a record on each line, open it in JSON Flattener instead.`);
    }
    pages.push({ ...pending, body });
    interim = false;
    pending = { label: null, status: null, headers: [] };
  }
  let interim = false;

  for (;;) {
    match(GAP);
    const start = at;
    // A response with a status line and no body (204) ends at the next separator or status line.
    const endResponse = () => {
      if (pending.status !== null) push(undefined);
      else if (pending.headers.length) fail('there are headers with no response after them', start);
    };
    if (at >= text.length) {
      endResponse();
      return pages;
    }
    const separator = match(SEPARATOR);
    if (separator) {
      endResponse();
      pending.label = separator[1]!.trim().slice(0, 200) || null;
      continue;
    }
    const status = match(STATUS);
    if (status) {
      if (!interim) endResponse();
      const code = Number(status[1]);
      // curl -i also prints 1xx, redirect and proxy CONNECT responses before the real one. When
      // another status line follows one of these, it was not a page.
      interim = code < 200 || (code >= 300 && code < 400) || /connection established/i.test(status[2]!);
      pending = { label: pending.label, status: code, headers: [] };
      headers();
      continue;
    }
    if (pending.headers.length === 0 && headers()) continue;
    const body = value(0);
    // Numbers, booleans and null have no closing bracket or quote, so they must end at whitespace
    // or the end of the text; otherwise "01" or "truefalse" would split into two documents.
    if ((typeof body === 'boolean' || body === null || body instanceof JsonNumber) && at < text.length) {
      const next = text.charCodeAt(at);
      if (next !== 32 && next !== 9 && next !== 10 && next !== 13 && next !== 0xfeff) unexpected();
    }
    push(body);
  }

  /** Header lines up to the blank line that ends them. False when there are none. */
  function headers(): boolean {
    const before = pending.headers.length;
    for (let header = match(HEADER); header; header = match(HEADER)) {
      pending.headers.push([header[1]!.toLowerCase(), header[2]!.trim()]);
    }
    return pending.headers.length > before;
  }
}
