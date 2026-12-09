/**
 * DAT-19 File Load Doctor (issue #12). Pure: reads a delimited text file's bytes, works out how it
 * is encoded and written, lists what would stop a loader (ragged records, mojibake, stray quotes),
 * and writes a cleaned copy as UTF-8 with one dialect. Nothing is repaired unless an option asks
 * for it, and every repair is listed in the output.
 */
import type { Diagnostic, ToolResult } from '@dataopskit/core';

const MiB = 1024 * 1024;
export const MAX_INPUT_BYTES = 128 * MiB;
/** The dialect is sniffed from this much text at the start of the file. */
export const SNIFF_CHARS = 64 * 1024;
export const SNIFF_RECORDS = 200;
/** How many ragged records and mojibake values the report lists; the counts cover the whole file. */
export const MAX_LISTED = 100;
export const PREVIEW_RECORDS = 10;
/** Characters of a record shown beside a ragged record. */
export const SNIPPET_CHARS = 120;

export type EncodingName = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252';
export type Delimiter = ',' | ';' | '\t' | '|';
export type Quote = '"' | "'" | 'none';
export type Escape = 'double' | 'backslash';

export const DELIMITERS: readonly Delimiter[] = [',', ';', '\t', '|'];
export const DELIMITER_NAMES: Record<Delimiter, string> = { ',': 'comma', ';': 'semicolon', '\t': 'tab', '|': 'pipe' };
export const ENCODING_LABELS: Record<EncodingName, string> = {
  'utf-8': 'UTF-8',
  'utf-16le': 'UTF-16 LE',
  'utf-16be': 'UTF-16 BE',
  // Browsers decode the "latin1" and "iso-8859-1" labels as windows-1252 (WHATWG Encoding).
  'windows-1252': 'Windows-1252 (Latin-1)',
};

export interface Dat19Input {
  name: string;
  bytes: Uint8Array;
}

export interface Dat19Options {
  encoding: 'auto' | EncodingName;
  delimiter: 'auto' | Delimiter;
  quote: 'auto' | Quote;
  escape: 'auto' | Escape;
  /** Records with fewer fields than the header. 'none' lists them and builds no file. */
  shortRecords: 'none' | 'pad' | 'drop';
  /** Records with more fields than the header. */
  longRecords: 'none' | 'truncate' | 'drop';
  fixMojibake: boolean;
  outputDelimiter: Delimiter;
  lineEnding: 'lf' | 'crlf';
  bom: boolean;
}

export const DEFAULT_OPTIONS: Dat19Options = {
  encoding: 'auto',
  delimiter: 'auto',
  quote: 'auto',
  escape: 'auto',
  shortRecords: 'none',
  longRecords: 'none',
  fixMojibake: false,
  outputDelimiter: ',',
  lineEnding: 'lf',
  bom: false,
};

export type Source = 'bom' | 'detected' | 'chosen';

export interface EncodingReport {
  name: EncodingName;
  label: string;
  source: Source;
  bom: boolean;
  /** Why this encoding, in a sentence. */
  reason: string;
}

export interface DialectReport {
  delimiter: Delimiter;
  quote: Quote;
  escape: Escape;
  source: 'detected' | 'chosen';
  /** Line breaks between records, by kind. Breaks inside quoted values are counted apart. */
  lineEndings: { lf: number; crlf: number; cr: number };
  /** Quoted values that hold a line break. */
  embeddedBreaks: number;
  /** Empty lines in a file of more than one column; they are left out of the cleaned file. */
  blankLines: number;
}

export interface RaggedRecord {
  /** 1-based data record (the header is not counted) and the line it starts on. */
  record: number;
  line: number;
  fields: number;
  /** The start of the record as it is in the file. */
  snippet: string;
  /** What the cleaned file does with it. */
  action: 'listed' | 'padded' | 'truncated' | 'dropped';
}

export interface MojibakeValue {
  /** 0 is the header. */
  record: number;
  column: string;
  before: string;
  after: string;
}

export interface Dat19Output {
  name: string;
  bytes: number;
  encoding: EncodingReport;
  dialect: DialectReport;
  header: string[];
  /** Data records read, not counting the header or blank lines. */
  records: number;
  ragged: { short: number; long: number; listed: RaggedRecord[] };
  mojibake: { values: number; listed: MojibakeValue[] };
  /** Every change the cleaned file makes, in words, for the record. */
  repairs: string[];
  /** The header and first records of the cleaned file. */
  preview: string[][];
  /** The cleaned file, or null when a choice is still needed (`blocked` says which). */
  cleaned: { name: string; bytes: Uint8Array; records: number } | null;
  blocked: string | null;
}

/* ------------------------------------------------------------------------------------------ */
/* Encoding                                                                                    */
/* ------------------------------------------------------------------------------------------ */

/** The offset of the first byte that is not part of valid UTF-8, or -1. Follows RFC 3629 (no overlongs or surrogates). */
export function firstInvalidUtf8(b: Uint8Array): number {
  const n = b.length;
  let i = 0;
  while (i < n) {
    const c = b[i]!;
    if (c < 0x80) {
      i += 1;
      continue;
    }
    let need: number;
    let lo = 0x80;
    let hi = 0xbf;
    if (c >= 0xc2 && c <= 0xdf) need = 1;
    else if (c >= 0xe0 && c <= 0xef) {
      need = 2;
      if (c === 0xe0) lo = 0xa0;
      if (c === 0xed) hi = 0x9f;
    } else if (c >= 0xf0 && c <= 0xf4) {
      need = 3;
      if (c === 0xf0) lo = 0x90;
      if (c === 0xf4) hi = 0x8f;
    } else return i;
    if (i + need >= n) return i;
    const c1 = b[i + 1]!;
    if (c1 < lo || c1 > hi) return i;
    for (let k = 2; k <= need; k += 1) {
      const ck = b[i + k]!;
      if (ck < 0x80 || ck > 0xbf) return i;
    }
    i += need + 1;
  }
  return -1;
}

const WINDOWS_1252 = new TextDecoder('windows-1252');
/** Each character Windows-1252 decodes a byte 0x80–0xFF to, and back. */
const CP1252_BYTE = (() => {
  const all = new Uint8Array(128);
  for (let i = 0; i < 128; i += 1) all[i] = 0x80 + i;
  const chars = WINDOWS_1252.decode(all);
  const map = new Map<string, number>();
  for (let i = 0; i < 128; i += 1) map.set(chars[i]!, 0x80 + i);
  return map;
})();

/** Text as Windows-1252 bytes. Characters it can't hold throw: used for samples and tests. */
export function encodeWindows1252(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) out[i] = code;
    else {
      const byte = CP1252_BYTE.get(text[i]!);
      if (byte === undefined) throw new RangeError(`Windows-1252 has no byte for U+${code.toString(16).toUpperCase().padStart(4, '0')}.`);
      out[i] = byte;
    }
  }
  return out;
}

type Magic = { bytes: number[]; what: string };
const NOT_TEXT: readonly Magic[] = [
  { bytes: [0x50, 0x41, 0x52, 0x31], what: 'a Parquet file. Open it in the Parquet, CSV and JSON Viewer instead' },
  { bytes: [0x50, 0x4b, 0x03, 0x04], what: 'a ZIP archive (an .xlsx workbook is one). Export the sheet as CSV first' },
  { bytes: [0x1f, 0x8b], what: 'gzip-compressed. Decompress it first' },
  { bytes: [0x28, 0xb5, 0x2f, 0xfd], what: 'Zstandard-compressed. Decompress it first' },
  { bytes: [0x25, 0x50, 0x44, 0x46], what: 'a PDF document, not a text file' },
];

function startsWith(b: Uint8Array, prefix: readonly number[]): boolean {
  return b.length >= prefix.length && prefix.every((x, i) => b[i] === x);
}

/** UTF-16 without a BOM: text that is mostly ASCII has a zero in every other byte. */
function utf16Guess(b: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  const n = Math.min(b.length - (b.length % 2), 64 * 1024);
  if (n < 4) return null;
  let even = 0;
  let odd = 0;
  for (let i = 0; i < n; i += 2) {
    if (b[i] === 0) even += 1;
    if (b[i + 1] === 0) odd += 1;
  }
  const pairs = n / 2;
  if (odd > pairs * 0.3 && even < pairs * 0.05) return 'utf-16le';
  if (even > pairs * 0.3 && odd < pairs * 0.05) return 'utf-16be';
  return null;
}

function hasNul(b: Uint8Array): boolean {
  return b.subarray(0, 64 * 1024).includes(0);
}

const BOMS: Record<EncodingName, readonly number[] | null> = {
  'utf-8': [0xef, 0xbb, 0xbf],
  'utf-16le': [0xff, 0xfe],
  'utf-16be': [0xfe, 0xff],
  'windows-1252': null,
};

interface Decoded {
  text: string;
  encoding: EncodingReport;
  diagnostics: Diagnostic[];
}

function decodeAs(bytes: Uint8Array, name: EncodingName, source: Source, reason: string): Decoded {
  const bom = BOMS[name];
  const hasBom = bom !== null && startsWith(bytes, bom);
  const body = hasBom ? bytes.subarray(bom!.length) : bytes;
  const diagnostics: Diagnostic[] = [];
  let text: string;
  if (name === 'windows-1252') {
    text = WINDOWS_1252.decode(body);
    // WHATWG maps the five bytes Windows-1252 leaves undefined to C1 control characters.
    const c1 = text.match(/[\u0080-\u009f]/g)?.length ?? 0;
    if (c1 > 0) {
      diagnostics.push({
        level: 'warning',
        code: 'CONTROL_CHARACTERS',
        message: `${count(c1, 'byte')} (0x81, 0x8D, 0x8F, 0x90 or 0x9D) ${c1 === 1 ? 'has' : 'have'} no character in Windows-1252 and became control characters. The file may be in another encoding.`,
      });
    }
  } else {
    try {
      text = new TextDecoder(name, { fatal: true, ignoreBOM: true }).decode(body);
    } catch (failure) {
      if (!(failure instanceof TypeError)) throw failure;
      text = new TextDecoder(name, { ignoreBOM: true }).decode(body);
      const replaced = text.match(/�/g)?.length ?? 0;
      diagnostics.push({
        level: 'warning',
        code: 'INVALID_BYTES',
        message: `The file is not valid ${ENCODING_LABELS[name]}: ${count(replaced, 'character')} became U+FFFD (�). Choose another encoding if that is wrong.`,
      });
    }
  }
  return { text, encoding: { name, label: ENCODING_LABELS[name], source, bom: hasBom, reason }, diagnostics };
}

/** Works out the encoding (or uses the chosen one) and decodes it, or says why the file is not text. */
export function decodeFile(bytes: Uint8Array, choice: Dat19Options['encoding']): Decoded | Diagnostic {
  if (choice !== 'auto') return decodeAs(bytes, choice, 'chosen', `${ENCODING_LABELS[choice]}, as chosen.`);
  if (startsWith(bytes, BOMS['utf-8']!)) return decodeAs(bytes, 'utf-8', 'bom', 'The file starts with a UTF-8 byte order mark.');
  if (startsWith(bytes, [0xff, 0xfe, 0, 0]) || startsWith(bytes, [0, 0, 0xfe, 0xff])) {
    return { level: 'error', code: 'UNSUPPORTED_ENCODING', message: 'The file starts with a UTF-32 byte order mark. Save it as UTF-8 and try again.' };
  }
  if (startsWith(bytes, BOMS['utf-16le']!)) return decodeAs(bytes, 'utf-16le', 'bom', 'The file starts with a UTF-16 little-endian byte order mark.');
  if (startsWith(bytes, BOMS['utf-16be']!)) return decodeAs(bytes, 'utf-16be', 'bom', 'The file starts with a UTF-16 big-endian byte order mark.');
  for (const magic of NOT_TEXT) {
    if (startsWith(bytes, magic.bytes)) return { level: 'error', code: 'NOT_TEXT', message: `This is ${magic.what}.` };
  }
  const wide = utf16Guess(bytes);
  if (wide) {
    const decoded = decodeAs(bytes, wide, 'detected', `Every other byte is zero, as in ${ENCODING_LABELS[wide]} text without a byte order mark.`);
    decoded.diagnostics.unshift({
      level: 'info',
      code: 'NO_BOM',
      message: `Read as ${ENCODING_LABELS[wide]} from the pattern of zero bytes; the file has no byte order mark. Choose the encoding if that is wrong.`,
    });
    return decoded;
  }
  if (hasNul(bytes)) {
    return { level: 'error', code: 'NOT_TEXT', message: 'The file holds zero bytes, so it is binary or in an encoding this tool does not read. Choose an encoding to read it anyway.' };
  }
  const bad = firstInvalidUtf8(bytes);
  if (bad === -1) {
    const ascii = !bytes.some((x) => x >= 0x80);
    return decodeAs(bytes, 'utf-8', 'detected', ascii ? 'Every byte is ASCII, which reads the same in UTF-8.' : 'Every byte sequence is valid UTF-8.');
  }
  return decodeAs(
    bytes,
    'windows-1252',
    'detected',
    `Byte ${(bad + 1).toLocaleString('en-US')} (0x${bytes[bad]!.toString(16).toUpperCase().padStart(2, '0')}) is not valid UTF-8, and Windows-1252 reads every byte. Check accented letters in the preview.`,
  );
}

/* ------------------------------------------------------------------------------------------ */
/* Mojibake: UTF-8 bytes read as Windows-1252 ("CafÃ©" for "Café")                          */
/* ------------------------------------------------------------------------------------------ */

const MOJIBAKE_LEAD = /[Â-ô]/;

/**
 * Reverses UTF-8-read-as-Windows-1252 where it is unambiguous: a lead character (Â–ô) followed by
 * the continuation characters its byte needs, which together form one valid UTF-8 character.
 * Anything else is left exactly as it was.
 */
export function repairMojibake(value: string): string {
  if (!MOJIBAKE_LEAD.test(value)) return value;
  let out = '';
  let i = 0;
  while (i < value.length) {
    const lead = CP1252_BYTE.get(value[i]!);
    const need = lead === undefined ? 0 : lead >= 0xc2 && lead <= 0xdf ? 1 : lead >= 0xe0 && lead <= 0xef ? 2 : lead >= 0xf0 && lead <= 0xf4 ? 3 : 0;
    if (need > 0 && i + need < value.length) {
      const bytes = [lead!];
      for (let k = 1; k <= need; k += 1) {
        const b = CP1252_BYTE.get(value[i + k]!);
        if (b === undefined || b > 0xbf) break;
        bytes.push(b);
      }
      if (bytes.length === need + 1) {
        const arr = Uint8Array.from(bytes);
        if (firstInvalidUtf8(arr) === -1) {
          out += new TextDecoder('utf-8').decode(arr);
          i += need + 1;
          continue;
        }
      }
    }
    out += value[i];
    i += 1;
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* Records                                                                                     */
/* ------------------------------------------------------------------------------------------ */

export interface Dialect {
  delimiter: Delimiter;
  quote: Quote;
  escape: Escape;
}

export interface ParsedRecord {
  fields: string[];
  /** Per field: it was quoted and empty (""), which loaders read as an empty string rather than NULL. */
  quotedEmpty: boolean[];
  /** 1-based line the record starts on. */
  line: number;
  /** Offsets of the record in the text. */
  start: number;
  end: number;
  /** The line break that ended it, or '' at the end of the file. */
  newline: '' | '\n' | '\r\n' | '\r';
  /** A single empty unquoted field: an empty line. */
  blank: boolean;
}

export interface ParseIssue {
  code: 'TEXT_AFTER_QUOTE' | 'UNCLOSED_QUOTE';
  line: number;
}

const LF = 10;
const CR = 13;
const BACKSLASH = 92;

/**
 * Reads records one at a time. A quote opens a quoted value only at the start of a field. Text
 * after a closing quote is kept as part of the value and reported. An unclosed quote at the end
 * of the text is reported once; the rest of the text becomes that value.
 */
export function* records(text: string, dialect: Dialect, issues: ParseIssue[] = []): Generator<ParsedRecord> {
  const n = text.length;
  const delim = dialect.delimiter.charCodeAt(0);
  const quote = dialect.quote === 'none' ? -1 : dialect.quote.charCodeAt(0);
  const backslash = dialect.escape === 'backslash';
  let i = 0;
  let line = 1;
  if (n === 0) return;
  while (i < n) {
    const start = i;
    const startLine = line;
    const fields: string[] = [];
    const quotedEmpty: boolean[] = [];
    let newline: ParsedRecord['newline'] = '';
    for (;;) {
      let value = '';
      let wasQuoted = false;
      if (text.charCodeAt(i) === quote) {
        wasQuoted = true;
        const openLine = line;
        i += 1;
        let chunk = i;
        let closed = false;
        while (i < n) {
          const c = text.charCodeAt(i);
          if (backslash && c === BACKSLASH && i + 1 < n) {
            const next = text.charCodeAt(i + 1);
            if (next === quote || next === BACKSLASH) {
              value += text.slice(chunk, i);
              i += 1;
              chunk = i;
              i += 1;
              continue;
            }
          }
          if (c === quote) {
            if (!backslash && text.charCodeAt(i + 1) === quote) {
              value += text.slice(chunk, i + 1);
              i += 2;
              chunk = i;
              continue;
            }
            value += text.slice(chunk, i);
            i += 1;
            closed = true;
            break;
          }
          if (c === LF) line += 1;
          else if (c === CR && text.charCodeAt(i + 1) !== LF) line += 1;
          i += 1;
        }
        if (!closed) {
          value += text.slice(chunk, i);
          issues.push({ code: 'UNCLOSED_QUOTE', line: openLine });
        }
        // Text after the closing quote stays in the value.
        const tail = i;
        while (i < n) {
          const c = text.charCodeAt(i);
          if (c === delim || c === LF || c === CR) break;
          i += 1;
        }
        if (i > tail) {
          value += text.slice(tail, i);
          issues.push({ code: 'TEXT_AFTER_QUOTE', line });
        }
      } else {
        const s = i;
        while (i < n) {
          const c = text.charCodeAt(i);
          if (c === delim || c === LF || c === CR) break;
          i += 1;
        }
        value = text.slice(s, i);
      }
      fields.push(value);
      quotedEmpty.push(wasQuoted && value === '');
      if (i >= n) break;
      const c = text.charCodeAt(i);
      if (c === delim) {
        i += 1;
        if (i >= n) {
          fields.push('');
          quotedEmpty.push(false);
          break;
        }
        continue;
      }
      newline = c === CR && text.charCodeAt(i + 1) === LF ? '\r\n' : c === CR ? '\r' : '\n';
      i += newline.length;
      line += 1;
      break;
    }
    const blank = fields.length === 1 && fields[0] === '' && !quotedEmpty[0];
    yield { fields, quotedEmpty, line: startLine, start, end: i, newline, blank };
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Dialect                                                                                     */
/* ------------------------------------------------------------------------------------------ */

interface Candidate {
  dialect: Dialect;
  consistency: number;
  issues: number;
  width: number;
  order: number;
}

function score(text: string, dialect: Dialect, truncated: boolean, order: number): Candidate {
  const issues: ParseIssue[] = [];
  const widths: number[] = [];
  for (const record of records(text, dialect, issues)) {
    if (record.blank) continue;
    widths.push(record.fields.length);
    if (widths.length >= SNIFF_RECORDS) break;
  }
  // The sample may end inside a record: leave its last record and an unclosed quote at its end out.
  if (truncated && widths.length > 1) widths.pop();
  const counted = issues.filter((x) => !(truncated && x.code === 'UNCLOSED_QUOTE')).length;
  if (widths.length === 0) return { dialect, consistency: 0, issues: counted, width: 0, order };
  const header = widths[0]!;
  const same = widths.filter((w) => w === header).length;
  return { dialect, consistency: same / widths.length, issues: counted, width: header, order };
}

function better(a: Candidate, b: Candidate): number {
  // A single column is the fallback, never a better reading.
  const multiA = a.width > 1 ? 1 : 0;
  const multiB = b.width > 1 ? 1 : 0;
  return multiB - multiA || b.consistency - a.consistency || a.issues - b.issues || b.width - a.width || a.order - b.order;
}

export interface Sniffed {
  dialect: Dialect;
  /** Another reading with another delimiter scored the same. */
  tie: Delimiter | null;
}

/** Picks the delimiter, quote and escape that read the start of the file most consistently. */
export function sniffDialect(text: string, fixed: Partial<Dialect> = {}): Sniffed {
  const truncated = text.length > SNIFF_CHARS;
  const sample = truncated ? text.slice(0, SNIFF_CHARS) : text;
  const candidates: Candidate[] = [];
  let order = 0;
  for (const delimiter of fixed.delimiter ? [fixed.delimiter] : DELIMITERS) {
    // A single quote comes last: it is chosen only when it reads the file better than no quoting.
    for (const quote of fixed.quote ? [fixed.quote] : (['"', 'none', "'"] as const)) {
      const escapes: readonly Escape[] = fixed.escape ? [fixed.escape] : quote === 'none' ? ['double'] : ['double', 'backslash'];
      for (const escape of escapes) {
        candidates.push(score(sample, { delimiter, quote, escape }, truncated, order));
        order += 1;
      }
    }
  }
  candidates.sort(better);
  const best = candidates[0]!;
  const rival = candidates.find((c) => c.dialect.delimiter !== best.dialect.delimiter);
  const tie =
    rival && best.width > 1 && rival.width > 1 && rival.consistency === best.consistency && rival.issues === best.issues && rival.width === best.width
      ? rival.dialect.delimiter
      : null;
  return { dialect: best.dialect, tie };
}

/* ------------------------------------------------------------------------------------------ */
/* Cleaning                                                                                    */
/* ------------------------------------------------------------------------------------------ */

function count(n: number, noun: string, plural = `${noun}s`): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? noun : plural}`;
}

/** A value as RFC 4180 writes it: quoted when it holds the delimiter, a quote or a line break. */
export function writeField(value: string, quotedEmpty: boolean, delimiter: string): string {
  if (quotedEmpty) return '""';
  if (value.includes('"') || value.includes(delimiter) || value.includes('\n') || value.includes('\r')) return `"${value.replaceAll('"', '""')}"`;
  return value;
}

/** "line 4" or "lines 3, 9 and 12 more": the first few line numbers, then how many others of `total`. */
export function lineList(lines: readonly number[], total = lines.length): string {
  const shown = lines.slice(0, 5).map((l) => l.toLocaleString('en-US'));
  const word = total === 1 ? 'line' : 'lines';
  if (total > shown.length) return `${word} ${shown.join(', ')} and ${(total - shown.length).toLocaleString('en-US')} more`;
  return `${word} ${shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown.join('')}`;
}

/** A safe download name: the input's base name, then ".clean.csv" (or .tsv). */
export function cleanedName(name: string, delimiter: Delimiter): string {
  const base = (name.replace(/\.[^.]*$/, '') || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 100);
  return `${base}.clean.${delimiter === '\t' ? 'tsv' : 'csv'}`;
}

/** The tool: report and, when every choice is made, the cleaned file. */
export function doctorFile(input: Dat19Input, options: Dat19Options): ToolResult<Dat19Output> {
  const { bytes } = input;
  if (bytes.length === 0) return { ok: false, diagnostics: [{ level: 'error', code: 'EMPTY_FILE', message: 'The file is empty.' }] };
  if (bytes.length > MAX_INPUT_BYTES) {
    return {
      ok: false,
      diagnostics: [{ level: 'error', code: 'FILE_TOO_LARGE', message: `The file is ${(bytes.length / MiB).toFixed(1)} MiB; this tool reads up to ${MAX_INPUT_BYTES / MiB} MiB.` }],
    };
  }

  const decoded = decodeFile(bytes, options.encoding);
  if (!('text' in decoded)) return { ok: false, diagnostics: [decoded] };
  const diagnostics = [...decoded.diagnostics];
  const { text, encoding } = decoded;
  if (text.trim() === '') return { ok: false, diagnostics: [...diagnostics, { level: 'error', code: 'EMPTY_FILE', message: 'The file holds only blank space.' }] };

  const fixed: Partial<Dialect> = {};
  if (options.delimiter !== 'auto') fixed.delimiter = options.delimiter;
  if (options.quote !== 'auto') fixed.quote = options.quote;
  if (options.escape !== 'auto') fixed.escape = options.escape;
  const sniffed = sniffDialect(text, fixed);
  const dialect = sniffed.dialect;
  const allChosen = options.delimiter !== 'auto' && options.quote !== 'auto' && options.escape !== 'auto';
  if (sniffed.tie && options.delimiter === 'auto') {
    diagnostics.push({
      level: 'info',
      code: 'AMBIGUOUS_DIALECT',
      message: `The ${DELIMITER_NAMES[dialect.delimiter]} and ${DELIMITER_NAMES[sniffed.tie]} read the file equally well; it is read with the ${DELIMITER_NAMES[dialect.delimiter]}. Choose the delimiter if that is wrong.`,
    });
  }

  const issues: ParseIssue[] = [];
  const lineEndings = { lf: 0, crlf: 0, cr: 0 };
  let embeddedBreaks = 0;
  let quoteLed = 0;
  let quoteLedLine = 0;
  let blankLines = 0;
  let header: string[] | null = null;
  let headerQuotedEmpty: boolean[] = [];
  let width = 0;
  let dataRecords = 0;
  let short = 0;
  let long = 0;
  const shortLines: number[] = [];
  const longLines: number[] = [];
  const listed: RaggedRecord[] = [];
  let mojibakeValues = 0;
  const mojibakeListed: MojibakeValue[] = [];
  let lostFields = 0;
  const preview: string[][] = [];
  const outDelim = options.outputDelimiter;
  const eol = options.lineEnding === 'crlf' ? '\r\n' : '\n';
  const out: string[] = [];
  let written = 0;

  const fix = (value: string, record: number, column: number): string => {
    const repaired = repairMojibake(value);
    if (repaired === value) return value;
    mojibakeValues += 1;
    if (mojibakeListed.length < MAX_LISTED) {
      const name = record === 0 ? `column ${column + 1}` : header?.[column] || `column ${column + 1}`;
      mojibakeListed.push({ record, column: name, before: value, after: repaired });
    }
    return options.fixMojibake ? repaired : value;
  };

  let quotedOut = 0;
  const emit = (fields: readonly string[], quotedEmpty: readonly boolean[]) => {
    const written = fields.map((f, c) => writeField(f, quotedEmpty[c] ?? false, outDelim));
    for (const w of written) if (w.charCodeAt(0) === 34) quotedOut += 1;
    out.push(written.join(outDelim) + eol);
    if (preview.length <= PREVIEW_RECORDS) preview.push([...fields]);
  };

  for (const record of records(text, dialect, issues)) {
    if (record.newline === '\n') lineEndings.lf += 1;
    else if (record.newline === '\r\n') lineEndings.crlf += 1;
    else if (record.newline === '\r') lineEndings.cr += 1;
    for (let c = 0; c < record.fields.length; c += 1) {
      const v = record.fields[c]!;
      if (v.includes('\n') || v.includes('\r')) embeddedBreaks += 1;
      if (dialect.quote === 'none' && v.charCodeAt(0) === 34) {
        if (quoteLed === 0) quoteLedLine = record.line;
        quoteLed += 1;
      }
    }

    if (header === null) {
      header = record.fields.map((f, c) => fix(f, 0, c));
      headerQuotedEmpty = record.quotedEmpty;
      width = header.length;
      emit(header, headerQuotedEmpty);
      continue;
    }
    if (record.blank && width > 1) {
      blankLines += 1;
      continue;
    }
    dataRecords += 1;
    let fields = record.fields;
    let quotedEmpty = record.quotedEmpty;
    let action: RaggedRecord['action'] | null = null;
    if (fields.length < width) {
      short += 1;
      if (shortLines.length < 1000) shortLines.push(record.line);
      action = options.shortRecords === 'pad' ? 'padded' : options.shortRecords === 'drop' ? 'dropped' : 'listed';
      if (action === 'padded') {
        fields = [...fields, ...Array<string>(width - fields.length).fill('')];
        quotedEmpty = [...quotedEmpty, ...Array<boolean>(width - quotedEmpty.length).fill(false)];
      }
    } else if (fields.length > width) {
      long += 1;
      if (longLines.length < 1000) longLines.push(record.line);
      action = options.longRecords === 'truncate' ? 'truncated' : options.longRecords === 'drop' ? 'dropped' : 'listed';
      if (action === 'truncated') {
        lostFields += fields.slice(width).filter((f) => f !== '').length;
        fields = fields.slice(0, width);
        quotedEmpty = quotedEmpty.slice(0, width);
      }
    }
    if (action !== null && listed.length < MAX_LISTED) {
      const raw = text.slice(record.start, Math.min(record.end, record.start + SNIPPET_CHARS + 2)).replace(/[\r\n]+$/, '');
      listed.push({
        record: dataRecords,
        line: record.line,
        fields: record.fields.length,
        snippet: raw.length > SNIPPET_CHARS ? `${raw.slice(0, SNIPPET_CHARS)}…` : raw,
        action,
      });
    }
    // Dropped records are not checked for mojibake, as truncated fields are not: the count covers what the cleaned file holds.
    if (action === 'dropped') continue;
    emit(fields.map((f, c) => fix(f, dataRecords, c)), quotedEmpty);
    written += 1;
  }

  const unclosed = issues.find((x) => x.code === 'UNCLOSED_QUOTE');
  if (unclosed) {
    return {
      ok: false,
      diagnostics: [
        ...diagnostics,
        {
          level: 'error',
          code: 'UNCLOSED_QUOTE',
          message: `A quoted value that starts on line ${unclosed.line.toLocaleString('en-US')} is never closed, so the rest of the file would be one value. If the file doesn't quote values, set Quote to "None".`,
        },
      ],
    };
  }
  header ??= [];

  const afterQuote = issues.filter((x) => x.code === 'TEXT_AFTER_QUOTE');
  if (afterQuote.length > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'TEXT_AFTER_QUOTE',
      message: `${count(afterQuote.length, 'value')} ${afterQuote.length === 1 ? 'has' : 'have'} text after the closing quote (${lineList(afterQuote.map((x) => x.line))}); the text is kept in the value. ${dialect.escape === 'double' ? 'If the file escapes quotes with a backslash, set Escape to "Backslash".' : ''}`.trim(),
    });
  }
  if (quoteLed > 0 && options.quote === 'auto') {
    diagnostics.push({
      level: 'info',
      code: 'QUOTES_AS_TEXT',
      message: `${count(quoteLed, 'value')} ${quoteLed === 1 ? 'starts' : 'start'} with a double quote (first on line ${quoteLedLine.toLocaleString('en-US')}), but reading quotes made the file less consistent (a quote that never closes, or text after a closing quote), so quotes are kept as ordinary characters. Set Quote to "Double quote" to see where.`,
    });
  }
  const endings = (['lf', 'crlf', 'cr'] as const).filter((k) => lineEndings[k] > 0);
  if (endings.length > 1) {
    diagnostics.push({
      level: 'warning',
      code: 'MIXED_LINE_ENDINGS',
      message: `The file mixes line endings (${endings.map((k) => `${lineEndings[k].toLocaleString('en-US')} ${k.toUpperCase()}`).join(', ')}). The cleaned file uses ${options.lineEnding.toUpperCase()} throughout.`,
    });
  }
  const names = header.map((h) => h.trim());
  const emptyNames = names.filter((h) => h === '').length;
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const h of names) {
    const key = h.toLowerCase();
    if (h !== '' && seen.has(key)) repeated.add(h);
    seen.add(key);
  }
  if (emptyNames > 0 || repeated.size > 0) {
    const parts = [];
    if (emptyNames > 0) parts.push(`${count(emptyNames, 'empty name')}`);
    if (repeated.size > 0) parts.push(`repeated ${repeated.size === 1 ? 'name' : 'names'} ${[...repeated].map((r) => `"${r}"`).join(', ')}`);
    diagnostics.push({
      level: 'info',
      code: 'HEADER_NAMES',
      message: `The header has ${parts.join(' and ')}. Most loaders rename these columns; the cleaned file keeps the header as it is.`,
    });
  }

  const repairs: string[] = [];
  if (encoding.name !== 'utf-8') {
    repairs.push(`Re-encoded from ${encoding.label} to UTF-8${options.bom ? ' with a byte order mark' : ''}.`);
  } else if (encoding.bom !== options.bom) {
    repairs.push(options.bom ? 'Added a UTF-8 byte order mark.' : 'Removed the UTF-8 byte order mark.');
  }
  if (dialect.delimiter !== outDelim) repairs.push(`Changed the delimiter from ${DELIMITER_NAMES[dialect.delimiter]} to ${DELIMITER_NAMES[outDelim]}.`);
  if ((dialect.quote !== '"' || dialect.escape !== 'double') && quotedOut > 0) {
    repairs.push('Rewrote quoting as double quotes, with a quote inside a value doubled ("").');
  }
  const otherEndings = (['lf', 'crlf', 'cr'] as const).filter((k) => k !== options.lineEnding && lineEndings[k] > 0);
  if (otherEndings.length > 0) {
    repairs.push(`Changed ${count(otherEndings.reduce((s, k) => s + lineEndings[k], 0), 'line ending')} (${otherEndings.map((k) => k.toUpperCase()).join(', ')}) to ${options.lineEnding.toUpperCase()}.`);
  }
  if (blankLines > 0) repairs.push(`Left out ${count(blankLines, 'blank line')}.`);
  if (short > 0 && options.shortRecords === 'pad') repairs.push(`Padded ${count(short, 'short record')} with empty fields (${lineList(shortLines, short)}).`);
  if (short > 0 && options.shortRecords === 'drop') repairs.push(`Dropped ${count(short, 'short record')} (${lineList(shortLines, short)}).`);
  if (long > 0 && options.longRecords === 'truncate') {
    repairs.push(
      `Cut ${count(long, 'long record')} to ${count(width, 'field')} (${lineList(longLines, long)}), losing ${count(lostFields, 'non-empty value')}.`,
    );
  }
  if (long > 0 && options.longRecords === 'drop') repairs.push(`Dropped ${count(long, 'long record')} (${lineList(longLines, long)}).`);
  if (mojibakeValues > 0 && options.fixMojibake) repairs.push(`Repaired mojibake in ${count(mojibakeValues, 'value')}.`);

  if (short > 0 || long > 0) {
    const parts = [];
    if (short > 0) parts.push(`${count(short, 'record')} with fewer fields than the header`);
    if (long > 0) parts.push(`${count(long, 'record')} with more`);
    diagnostics.push({
      level: 'warning',
      code: 'RAGGED_RECORDS',
      message: `The header has ${count(width, 'field')}; ${parts.join(' and ')}. Nothing is repaired until you choose what to do with them.`,
    });
  }
  if (mojibakeValues > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'MOJIBAKE',
      message: `${count(mojibakeValues, 'value')} ${mojibakeValues === 1 ? 'looks' : 'look'} like UTF-8 read as Windows-1252 ("Ã©" for "é").${options.fixMojibake ? ` The cleaned file repairs ${mojibakeValues === 1 ? 'it' : 'them'}.` : ` Tick "Repair mojibake" to fix ${mojibakeValues === 1 ? 'it' : 'them'} in the cleaned file.`}`,
    });
  }

  let blocked: string | null = null;
  if (short > 0 && options.shortRecords === 'none' && long > 0 && options.longRecords === 'none') blocked = 'Choose what to do with short and long records to build the cleaned file.';
  else if (short > 0 && options.shortRecords === 'none') blocked = 'Choose what to do with short records to build the cleaned file.';
  else if (long > 0 && options.longRecords === 'none') blocked = 'Choose what to do with long records to build the cleaned file.';

  let cleaned: Dat19Output['cleaned'] = null;
  if (blocked === null) {
    const body = new TextEncoder().encode(out.join(''));
    const fileBytes = options.bom ? new Uint8Array(body.length + 3) : body;
    if (options.bom) {
      fileBytes.set([0xef, 0xbb, 0xbf]);
      fileBytes.set(body, 3);
    }
    cleaned = { name: cleanedName(input.name, outDelim), bytes: fileBytes, records: written };
  }

  return {
    ok: true,
    diagnostics,
    output: {
      name: input.name,
      bytes: bytes.length,
      encoding,
      dialect: {
        ...dialect,
        source: allChosen ? 'chosen' : 'detected',
        lineEndings,
        embeddedBreaks,
        blankLines,
      },
      header,
      records: dataRecords,
      ragged: { short, long, listed },
      mojibake: { values: mojibakeValues, listed: mojibakeListed },
      repairs,
      preview,
      cleaned,
      blocked,
    },
  };
}
