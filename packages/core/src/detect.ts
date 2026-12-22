/**
 * The universal drop zone's recognizer (issue #62): which tools can open a file,
 * from its name, its browser type and its first bytes. Pure TypeScript with no DOM, so the web
 * page, the CLI and the MCP server can share it. It reads only the sample it is given: callers
 * pass the first SNIFF_BYTES of the file, never the whole file.
 */
import type { FileMatcher } from './types.ts';

/** How much of a file detection reads. Text rules that need the whole file apply only below this size. */
export const SNIFF_BYTES = 64 * 1024;

export interface FileSample {
  name: string;
  /** The whole file's size in bytes. */
  size: number;
  /** The browser's MIME type for the file, often empty. */
  type: string;
  /** The first bytes of the file, at most SNIFF_BYTES. */
  head: Uint8Array;
}

export interface DetectableTool {
  id: string;
  detects: readonly FileMatcher[];
  /** The tool's input limit (ToolDef.limits.maxInputBytes). A matcher's own maxInputBytes wins over it. */
  maxInputBytes?: number;
}

export interface ToolMatch {
  id: string;
  /** True when a content rule (magic bytes, JSON keys, CSV columns or a text pattern) matched, not only the name. */
  specific: boolean;
  /** True when the file is over the tool's input limit. */
  tooLarge: boolean;
  maxInputBytes?: number;
}

export type Detection =
  | { kind: 'empty' }
  | { kind: 'match'; label: string; matches: ToolMatch[] }
  | { kind: 'unknown'; label: string };

/** Known file signatures, for describing a file. Only Parquet is read today (DAT-03). */
const SIGNATURES: ReadonlyArray<readonly [string, string]> = [
  ['PAR1', 'Parquet'],
  ['Obj\x01', 'Avro'],
  ['\x1f\x8b', 'gzip-compressed'],
  ['PK\x03\x04', 'ZIP archive (including .xlsx)'],
  ['SQLite format 3\x00', 'SQLite database'],
  ['%PDF', 'PDF'],
  ['\x89PNG', 'PNG image'],
];

const EXTENSION_LABELS: Readonly<Record<string, string>> = {
  '.csv': 'CSV',
  '.tsv': 'TSV',
  '.json': 'JSON',
  '.ndjson': 'NDJSON',
  '.jsonl': 'NDJSON',
  '.yaml': 'YAML',
  '.yml': 'YAML',
  '.toml': 'TOML',
  '.sql': 'SQL',
  '.parquet': 'Parquet',
  '.txt': 'Text',
};

function startsWith(head: Uint8Array, latin1: string): boolean {
  if (head.length < latin1.length) return false;
  for (let i = 0; i < latin1.length; i += 1) if (head[i] !== latin1.charCodeAt(i)) return false;
  return true;
}

function extensionOf(name: string): string {
  const m = /\.[A-Za-z0-9]+$/.exec(name.trim());
  return m ? m[0].toLowerCase() : '';
}

/** What the sample's bytes say, worked out once and shared by every matcher. */
class Sniffed {
  readonly complete: boolean;
  /** The decoded text, or null when the sample is binary. */
  readonly text: string | null;
  private jsonRecord?: { value: unknown } | null;
  private openingKeys?: ReadonlySet<string> | null;
  private header?: string[] | null;

  constructor(readonly sample: FileSample) {
    this.complete = sample.size <= sample.head.length;
    this.text = decodeText(sample.head);
  }

  /** The parsed JSON record (a document, an array's first item, or NDJSON's first line), or null when it is not JSON. */
  json(): { value: unknown } | null {
    if (this.jsonRecord !== undefined) return this.jsonRecord;
    this.jsonRecord = null;
    const text = this.text?.trim();
    if (!text || (text[0] !== '{' && text[0] !== '[')) return null;
    const candidates = this.complete ? [text] : [];
    const firstLine = text.split('\n', 1)[0]!.trim();
    if (firstLine !== text || !this.complete) candidates.push(firstLine);
    for (const candidate of candidates) {
      try {
        const parsed: unknown = JSON.parse(candidate);
        this.jsonRecord = { value: Array.isArray(parsed) && parsed.length > 0 ? parsed[0] : parsed };
        break;
      } catch {
        // not JSON as a whole; try NDJSON's first line
      }
    }
    return this.jsonRecord;
  }

  /**
   * The top-level keys a JSON object opens with, when the file is longer than the sample, or null
   * when the sample does not open a JSON object. A large artifact such as a dbt manifest is one long
   * line, so JSON.parse can't read it from its first SNIFF_BYTES; its first keys are still there.
   */
  truncatedObjectKeys(): ReadonlySet<string> | null {
    if (this.openingKeys !== undefined) return this.openingKeys;
    this.openingKeys = this.complete || this.text === null ? null : scanOpeningKeys(this.text);
    return this.openingKeys;
  }

  /** The first line's cells, upper-cased, or null when there is no text. */
  csvHeader(): string[] | null {
    if (this.header !== undefined) return this.header;
    const line = this.text?.split('\n', 1)[0]?.replace(/\r$/, '') ?? null;
    this.header = line === null || line.trim() === '' ? null : splitHeader(line).map((c) => c.trim().toUpperCase());
    return this.header;
  }
}

/** UTF-8 text, or null for binary content (a NUL byte, or bytes that are not UTF-8). A leading BOM is dropped. */
function decodeText(head: Uint8Array): string | null {
  if (head.includes(0)) return null;
  try {
    // stream: true tolerates a character cut in half at the end of the sample.
    return new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true });
  } catch {
    return null;
  }
}

const isJsonSpace = (ch: string | undefined) => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

/**
 * The keys of a top-level JSON object cut off at the end of `text`: every string at depth 1 that is
 * followed by a colon. Null when the text does not start an object, a key is not valid JSON, or the
 * object closes inside the text (then the text was not a document cut short).
 */
function scanOpeningKeys(text: string): ReadonlySet<string> | null {
  let i = 0;
  while (isJsonSpace(text[i])) i += 1;
  if (text[i] !== '{') return null;
  const keys = new Set<string>();
  let depth = 0;
  for (; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
      if (i >= text.length) break; // cut inside a string
      if (depth !== 1) continue;
      let j = i + 1;
      while (isJsonSpace(text[j])) j += 1;
      if (text[j] !== ':') continue;
      try {
        keys.add(JSON.parse(text.slice(start, i + 1)) as string);
      } catch {
        return null;
      }
    } else if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return null;
    }
  }
  return keys;
}

/** Splits a header line on its most frequent delimiter, honoring double quotes. */
function splitHeader(line: string): string[] {
  const counts = [',', '\t', ';', '|'].map((d) => [d, line.split(d).length] as const);
  const delimiter = counts.reduce((best, c) => (c[1] > best[1] ? c : best))[0];
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      cells.push(cell);
      cell = '';
    } else cell += ch;
  }
  cells.push(cell);
  return cells;
}

function hasRule(m: FileMatcher): boolean {
  return Boolean(m.extensions?.length || m.mimeTypes?.length || m.namePattern || m.magic?.length || m.jsonKeys || m.csvColumns?.length || m.textPattern);
}

/** True when a content or filename-pattern rule matched, not only a generic extension. An empty jsonKeys list (any JSON) is not specific. */
function isSpecific(m: FileMatcher): boolean {
  return Boolean(m.namePattern || m.magic?.length || m.jsonKeys?.length || m.csvColumns?.length || m.textPattern);
}

function matcherMatches(m: FileMatcher, s: Sniffed): boolean {
  if (!hasRule(m)) return false;
  const { sample } = s;
  if (m.extensions?.length || m.mimeTypes?.length) {
    const ext = extensionOf(sample.name);
    const type = sample.type.split(';', 1)[0]!.trim().toLowerCase();
    const byName = Boolean(ext && m.extensions?.some((e) => e.toLowerCase() === ext));
    const byType = Boolean(type && m.mimeTypes?.some((t) => t.toLowerCase() === type));
    if (!byName && !byType) return false;
  }
  if (m.namePattern !== undefined) {
    const base = sample.name.trim().replace(/^.*[/\\]/, '');
    if (!new RegExp(m.namePattern).test(base)) return false;
  }
  if (m.magic?.length) {
    if (!m.magic.some((prefix) => startsWith(sample.head, prefix))) return false;
  } else if (s.text === null) {
    return false;
  }
  if (m.jsonKeys) {
    const record = s.json();
    if (record) {
      if (m.jsonKeys.length > 0) {
        const value = record.value;
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
        if (!m.jsonKeys.every((k) => Object.hasOwn(value, k))) return false;
      }
    } else {
      // A document longer than the sample: its opening top-level keys must include every key.
      // An empty list (any JSON) still needs a record that parses, as before.
      const keys = m.jsonKeys.length > 0 ? s.truncatedObjectKeys() : null;
      if (!keys || !m.jsonKeys.every((k) => keys.has(k))) return false;
    }
  }
  if (m.csvColumns?.length) {
    const header = s.csvHeader();
    if (!header || !m.csvColumns.every((c) => header.includes(c.toUpperCase()))) return false;
  }
  if (m.textPattern !== undefined) {
    if (!s.complete || s.text === null) return false;
    if (!new RegExp(m.textPattern).test(s.text.trim())) return false;
  }
  return true;
}

/** The extensions of text formats, whose label can carry a non-UTF-8 encoding (#43). */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(['.csv', '.tsv', '.json', '.ndjson', '.jsonl', '.yaml', '.yml', '.toml', '.sql', '.txt']);

/**
 * How a text-format file that isn't UTF-8 is encoded, as far as its first bytes say: UTF-32 or UTF-16
 * by its byte order mark, else "not UTF-8" when there is no NUL byte (a single-byte encoding such as
 * Windows-1252), else null: NUL bytes without a byte order mark read as binary.
 */
function otherEncoding(head: Uint8Array): string | null {
  // UTF-32 LE's mark (FF FE 00 00) starts like UTF-16 LE's (FF FE), so it is checked first.
  if ((head[0] === 0xff && head[1] === 0xfe && head[2] === 0 && head[3] === 0) || (head[0] === 0 && head[1] === 0 && head[2] === 0xfe && head[3] === 0xff)) {
    return 'UTF-32';
  }
  if ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) return 'UTF-16';
  return head.includes(0) ? null : 'not UTF-8';
}

/**
 * Describes a file for people: its signature, else its extension, else text or binary. A CSV in
 * Windows-1252 or UTF-16 is "CSV, not UTF-8" or "CSV, UTF-16", not "Binary file" (#43). The label only
 * describes: no tool reads text that isn't UTF-8 unless it says so.
 */
function describe(s: Sniffed): string {
  for (const [prefix, label] of SIGNATURES) if (startsWith(s.sample.head, prefix)) return label;
  const extension = extensionOf(s.sample.name);
  const byExtension = EXTENSION_LABELS[extension];
  if (byExtension && s.text !== null) return byExtension;
  if (byExtension && TEXT_EXTENSIONS.has(extension)) {
    const encoding = otherEncoding(s.sample.head);
    if (encoding) return `${byExtension}, ${encoding}`;
  }
  return s.text === null ? 'Binary file' : 'Text';
}

/**
 * The tools that can open a file, most specific first, then in the order given. A tool whose input
 * limit the file exceeds is still listed, marked tooLarge, so the page can say why it can't open it.
 */
export function detectFile(sample: FileSample, tools: readonly DetectableTool[]): Detection {
  if (sample.size === 0) return { kind: 'empty' };
  const sniffed = new Sniffed(sample);
  const found: Array<ToolMatch & { label?: string; order: number }> = [];
  tools.forEach((tool, order) => {
    const matching = tool.detects.filter((m) => matcherMatches(m, sniffed));
    if (matching.length === 0) return;
    const best = matching.find(isSpecific) ?? matching[0]!;
    const max = best.maxInputBytes ?? tool.maxInputBytes;
    found.push({
      id: tool.id,
      specific: isSpecific(best),
      tooLarge: max !== undefined && sample.size > max,
      ...(max !== undefined ? { maxInputBytes: max } : {}),
      ...(best.label ? { label: best.label } : {}),
      order,
    });
  });
  if (found.length === 0) return { kind: 'unknown', label: describe(sniffed) };
  found.sort((a, b) => Number(b.specific) - Number(a.specific) || a.order - b.order);
  const label = found.find((f) => f.specific && f.label)?.label ?? describe(sniffed);
  return { kind: 'match', label, matches: found.map(({ id, specific, tooLarge, maxInputBytes }) => ({ id, specific, tooLarge, ...(maxInputBytes !== undefined ? { maxInputBytes } : {}) })) };
}
