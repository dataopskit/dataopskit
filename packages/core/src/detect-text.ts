/**
 * Paste detection (issue #7): which tools can open a pasted snippet, from its text alone. The home
 * page and Quick-Open offer the matches; a click passes the text on with the sessionStorage
 * hand-off (handoff.ts), never in the URL. Pure TypeScript with no DOM.
 *
 * The matchers only look at the text: nothing is parsed beyond the shape checks below, nothing is
 * evaluated, and JSON.parse is the only parser that runs, on pastes no larger than the hand-off can
 * carry. Each candidate says why it matched and whether the match is only a guess (`likely: false`):
 * a 10-digit number may be a Unix time or a phone number, so the receiving tool, not this file,
 * reports whether the input worked (#42).
 */
import { MAX_HANDOFF_BYTES, type HandoffPayload } from './handoff.ts';

/** The `from` of a hand-off that carries the user's own paste. */
export const PASTE_SOURCE = 'paste';

/**
 * The most text the matchers read. A longer paste is only labelled from its first characters, and
 * its candidates are marked tooLarge: it can't be passed on, so the user pastes it in the tool.
 */
export const MAX_PASTE_CHARS = MAX_HANDOFF_BYTES;
/** Bounded character budget for oversized-paste sampling (wide rows fit within 16 KiB). */
const SAMPLE_CHARS = MAX_PASTE_CHARS;
const PREFIX_CHARS = 1024;

export type PasteKind =
  | 'jwt'
  | 'arn'
  | 'uuid'
  | 'hash'
  | 'cron'
  | 'epoch'
  | 'instant'
  | 'ipv4'
  | 'ipv6'
  | 'cidr-list'
  | 'toml'
  | 'yaml'
  | 'ndjson'
  | 'json'
  | 'sql'
  | 'table'
  | 'csv'
  | 'id-list';

export interface PasteCandidate {
  /** The tool's ID, e.g. "ORC-01". */
  id: string;
  /** Why the tool is offered, for people: "5-field cron expression". */
  reason: string;
  /** False when the snippet only might be this (a plain number as a Unix time, text that starts like JSON). */
  likely: boolean;
  /** True when the paste is too large to pass on: the user opens the tool and pastes it there. */
  tooLarge: boolean;
  /** What the hand-off sends: fields of the tool's input and options, and a phrase for its notice. */
  handoff: HandoffPayload;
}

export type PasteDetection =
  | { kind: 'empty' }
  | { kind: 'match'; snippet: PasteKind; label: string; candidates: PasteCandidate[] }
  | { kind: 'unknown' };

type Offer = Omit<PasteCandidate, 'tooLarge'>;
interface Found {
  snippet: PasteKind;
  label: string;
  offers: Offer[];
}

// --- JWT ----------------------------------------------------------------------------------------

/** One compact JWS/JWT: base64url header (a JSON object, so "eyJ"), payload and signature. As IDN-01's JWT_TEXT_PATTERN. */
const JWT = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
/** "Bearer eyJ…" or "Authorization: Bearer eyJ…", as copied from a request. */
const BEARER = /^(?:authorization:\s*)?bearer\s+/i;

function jwt(text: string): Found | null {
  const bearer = BEARER.exec(text);
  const token = bearer ? text.slice(bearer[0].length).trim() : text;
  if (!JWT.test(token)) return null;
  return {
    snippet: 'jwt',
    label: 'JWT',
    offers: [{
      id: 'IDN-01',
      reason: bearer ? 'A bearer token: a JWT after "Bearer"' : 'A JWT: three base64url parts, the header a JSON object',
      likely: true,
      handoff: { input: { token }, what: 'the pasted JWT' },
    }],
  };
}

// --- Cron ---------------------------------------------------------------------------------------

const CRON_PRESETS: ReadonlySet<string> = new Set(['@hourly', '@daily', '@weekly', '@monthly', '@yearly', '@annually']);
/**
 * One cron field: comma-separated items, each "*", "?", a number or a three-letter name, an
 * optional range end, step and Quartz suffix (L, W, #n). No nested quantifiers: linear time.
 */
const CRON_FIELD = /^(?:(?:\*|\?|L|LW|\d{1,4}[LW]?|[A-Za-z]{3})(?:-(?:\d{1,4}|[A-Za-z]{3}))?(?:\/\d{1,4})?(?:#\d)?)(?:,(?:\*|\?|L|LW|\d{1,4}[LW]?|[A-Za-z]{3})(?:-(?:\d{1,4}|[A-Za-z]{3}))?(?:\/\d{1,4})?(?:#\d)?)*$/;
const CRON_NAMES: ReadonlySet<string> = new Set(
  'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC SUN MON TUE WED THU FRI SAT'.split(' '),
);

/** True when every field is cron syntax and every three-letter word is a month or weekday name. */
function isCronFields(fields: readonly string[]): boolean {
  return fields.every(
    (f) => f.length <= 64 && CRON_FIELD.test(f) && (f.match(/[A-Za-z]{3}/g) ?? []).every((w) => CRON_NAMES.has(w.toUpperCase())),
  );
}

function cron(text: string): Found | null {
  if (text.length > 256 || text.includes('\n')) return null;
  const lower = text.toLowerCase();
  if (CRON_PRESETS.has(lower)) {
    return {
      snippet: 'cron',
      label: `Cron preset ${lower}`,
      offers: [
        { id: 'ORC-01', reason: `The cron preset ${lower}`, likely: true, handoff: { input: { expression: lower }, options: { profile: 'airflow' }, what: 'the pasted cron preset' } },
        { id: 'ORC-02', reason: `An Airflow schedule preset (${lower})`, likely: true, handoff: { input: { schedule: lower }, what: 'the pasted schedule' } },
      ],
    };
  }
  const fields = text.split(/\s+/);
  if (fields.length < 5 || fields.length > 7 || !isCronFields(fields)) return null;
  // A plain list of numbers ("1 2 3 4 5") is cron syntax, but rarely meant as one.
  const likely = fields.some((f) => /[*?/,\-#LW]|[A-Za-z]{3}/.test(f));
  if (fields.length === 5) {
    return {
      snippet: 'cron',
      label: 'Cron expression (5 fields)',
      offers: [
        { id: 'ORC-01', reason: 'A 5-field cron expression (minute to weekday)', likely, handoff: { input: { expression: text }, options: { profile: 'unix' }, what: 'the pasted cron expression' } },
        { id: 'ORC-02', reason: 'A 5-field cron schedule, as Airflow reads it', likely, handoff: { input: { schedule: text }, what: 'the pasted schedule' } },
      ],
    };
  }
  return {
    snippet: 'cron',
    label: `Cron expression (${fields.length} fields)`,
    offers: [{
      id: 'ORC-01',
      reason: `A ${fields.length}-field cron expression with seconds${fields.length === 7 ? ' and year' : ''}, as Quartz reads it`,
      likely,
      handoff: { input: { expression: text }, options: { profile: 'quartz' }, what: 'the pasted cron expression' },
    }],
  };
}

// --- Epoch and ISO instants ---------------------------------------------------------------------

/**
 * The unit a Unix time of this many digits most likely uses. The thresholds match ORC-04's auto
 * unit: below 10^11 seconds, below 10^14 milliseconds, below 10^17 microseconds, else nanoseconds.
 */
function epochUnit(digits: string): string {
  const n = digits.replace(/^0+/, '').length;
  return n <= 11 ? 'seconds' : n <= 14 ? 'milliseconds' : n <= 17 ? 'microseconds' : 'nanoseconds';
}

function epoch(text: string): Found | null {
  const m = /^-?(\d{9,19})$/.exec(text);
  if (!m) return null;
  const unit = epochUnit(m[1]!);
  return {
    snippet: 'epoch',
    label: 'Number',
    offers: [{
      id: 'ORC-04',
      // Any number this long could be an ID or a phone number: offered, never assumed.
      reason: `${m[1]!.length} digits: a Unix time in ${unit}, if it is a timestamp`,
      likely: false,
      handoff: { input: { value: text }, options: { direction: 'epoch-to-iso', unit: 'auto' }, what: 'the pasted number' },
    }],
  };
}

/** An ISO 8601 date and time: "T" or a space, optional seconds and fraction, optional Z or offset. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?([Zz]|[+-]\d{2}:?\d{2})?$/;

function instant(text: string): Found | null {
  const m = ISO_INSTANT.exec(text);
  if (!m) return null;
  const zoned = m[1] !== undefined;
  const offers: Offer[] = [{
    id: 'ORC-03',
    reason: zoned ? 'An ISO 8601 instant, to show in other timezones' : 'A date and time without an offset, to place in a timezone',
    likely: true,
    handoff: { input: { instant: text }, what: 'the pasted time' },
  }];
  if (zoned) {
    offers.push({
      id: 'ORC-04',
      reason: 'An ISO 8601 instant, to turn into a Unix time',
      likely: true,
      handoff: { input: { value: text }, options: { direction: 'iso-to-epoch', unit: 'seconds' }, what: 'the pasted time' },
    });
  }
  return { snippet: 'instant', label: zoned ? 'ISO 8601 instant' : 'Date and time', offers };
}

// --- IP addresses and CIDRs ---------------------------------------------------------------------

const OCTET = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
/** A strict dotted quad: no leading zeros, which some parsers read as octal. */
const IPV4 = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);
const HEX_GROUP = /^[0-9A-Fa-f]{1,4}$/;

/** True for IPv6 text (RFC 4291 §2.2): full, "::"-compressed or with an embedded IPv4 tail. No zone IDs. */
export function isIpv6(raw: string): boolean {
  if (raw.length > 45 || !/^[0-9A-Fa-f:.]+$/.test(raw) || raw.includes(':::')) return false;
  const halves = raw.split('::');
  if (halves.length > 2) return false;
  const groupsOf = (part: string, tail: boolean): number => {
    if (part === '') return 0;
    const pieces = part.split(':');
    let count = 0;
    for (let i = 0; i < pieces.length; i += 1) {
      const piece = pieces[i]!;
      if (piece.includes('.')) {
        if (!tail || i !== pieces.length - 1 || !IPV4.test(piece)) return -1;
        count += 2;
      } else if (HEX_GROUP.test(piece)) count += 1;
      else return -1;
    }
    return count;
  };
  if (halves.length === 2) {
    const head = groupsOf(halves[0]!, false);
    const tail = groupsOf(halves[1]!, true);
    return head >= 0 && tail >= 0 && head + tail <= 7;
  }
  return groupsOf(raw, true) === 8;
}

type Network = { family: 4 | 6; cidr: boolean };

/** An IPv4 or IPv6 address, or one with a /prefix in range. */
function network(token: string): Network | null {
  const slash = token.indexOf('/');
  const address = slash < 0 ? token : token.slice(0, slash);
  const prefix = slash < 0 ? null : token.slice(slash + 1);
  const family = IPV4.test(address) ? 4 : isIpv6(address) ? 6 : null;
  if (family === null) return null;
  if (prefix !== null && (!/^\d{1,3}$/.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128))) return null;
  return { family, cidr: prefix !== null };
}

/** The most lines a pasted CIDR list is checked for (NET-03 reads up to 10,000). */
const MAX_LIST_LINES = 2000;

function ip(text: string): Found | null {
  const lines = text.split('\n');
  if (lines.length === 1) {
    const net = network(text);
    if (!net) return null;
    const v = `IPv${net.family}`;
    if (net.family === 4 && !net.cidr) {
      return {
        snippet: 'ipv4',
        label: 'IPv4 address',
        offers: [{ id: 'NET-02', reason: 'An IPv4 address, to classify as private, public or special', likely: true, handoff: { input: { address: text }, what: 'the pasted address' } }],
      };
    }
    if (!net.cidr) {
      return {
        snippet: 'ipv6',
        label: 'IPv6 address',
        offers: [{ id: 'NET-03', reason: 'An IPv6 address, to check against other ranges', likely: true, handoff: { input: { list: text }, options: { mode: 'overlap' }, what: 'the pasted address' } }],
      };
    }
    const offers: Offer[] = [];
    if (net.family === 4) {
      offers.push({ id: 'NET-01', reason: 'An IPv4 CIDR block, to see its range and hosts', likely: true, handoff: { input: { cidr: text }, what: 'the pasted CIDR' } });
    }
    // Split in two: the planner's sample host plan may not fit the pasted block.
    offers.push({ id: 'NET-03', reason: `An ${v} CIDR block, to split into subnets`, likely: true, handoff: { input: { block: text }, options: { mode: 'split', splitBy: 'count', count: 2 }, what: 'the pasted CIDR' } });
    return { snippet: net.family === 4 ? 'ipv4' : 'ipv6', label: `${v} CIDR`, offers };
  }
  // A list: one network per line, as NET-03 reads it ("CIDR label", "label CIDR", "label = CIDR",
  // "#" comments). Every line with content must hold an address or CIDR.
  if (lines.length > MAX_LIST_LINES) return null;
  let networks = 0;
  let only = '';
  for (const raw of lines) {
    const line = raw.replace(/#.*/, '').trim();
    if (line === '') continue;
    const tokens = line.split(/[\s,=]+/);
    if (!tokens.some((t) => network(t) !== null)) return null;
    networks += 1;
    only = line;
  }
  // One network among comments and blank lines reads as that network alone.
  if (networks === 1 && !only.includes('\n') && network(only)) return ip(only);
  if (networks < 2) return null;
  return {
    snippet: 'cidr-list',
    label: `List of ${networks} networks`,
    offers: [{ id: 'NET-03', reason: `${networks} networks, one per line, to check for overlaps`, likely: true, handoff: { input: { list: text }, options: { mode: 'overlap' }, what: 'the pasted list' } }],
  };
}

// --- AWS ARN, UUID and hex hashes ---------------------------------------------------------------

/** Single-line AWS ARN with partition, service, optional region/account and non-whitespace resource. */
const AWS_ARN = /^arn:aws(?:-[a-z0-9-]+)?:[a-z0-9-]+:[a-z0-9-]*:(?:\d{12}|aws)?:\S+$/i;

function arn(text: string): Found | null {
  if (text.length > 4096 || text.includes('\n') || !AWS_ARN.test(text)) return null;
  return {
    snippet: 'arn',
    label: 'AWS ARN',
    offers: [{
      id: 'CLD-03',
      reason: 'An AWS ARN, to parse and check its partition, service, account and resource',
      likely: true,
      handoff: { input: { arn: text }, options: { mode: 'parse' }, what: 'the pasted ARN' },
    }],
  };
}

/** Standard 36-character hyphenated UUID, optionally prefixed with "urn:uuid:". */
const UUID = /^(?:urn:uuid:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function uuid(text: string): Found | null {
  if (text.length > 64 || text.includes('\n')) return null;
  const m = UUID.exec(text);
  if (!m) return null;
  return {
    snippet: 'uuid',
    label: 'UUID',
    offers: [{
      id: 'SWE-04',
      reason: 'A UUID, to inspect its version, variant and embedded timestamp',
      likely: true,
      handoff: { input: { id: m[1]! }, options: { mode: 'inspect' }, what: 'the pasted UUID' },
    }],
  };
}

const HASH_ALGORITHMS: Readonly<Record<number, string>> = {
  40: 'SHA-1',
  64: 'SHA-256',
  96: 'SHA-384',
  128: 'SHA-512',
};

function hash(text: string): Found | null {
  const algorithm = HASH_ALGORITHMS[text.length];
  if (!algorithm || !/^[0-9a-f]+$/i.test(text)) return null;
  // 40-char hex is frequently a git commit SHA rather than a file checksum.
  const likely = text.length !== 40;
  return {
    snippet: 'hash',
    label: `${algorithm} hash`,
    offers: [{
      id: 'SWE-04',
      reason: `A ${algorithm} digest (${text.length} hex characters), to compare against text or a file`,
      likely,
      handoff: { input: { expected: text }, options: { mode: 'hash' }, what: `the pasted ${algorithm} hash` },
    }],
  };
}

// --- TOML, YAML, JSON and SQL -------------------------------------------------------------------

// Dots are only separators, never inside the key class (avoids exponential backtracking on runs of dots).
const TOML_SECTION = /^\s*\[{1,2}\s*[A-Za-z0-9_-]+(?:\s*\.\s*[A-Za-z0-9_-]+)*\s*\]{1,2}\s*(?:#.*)?$/;
// Require TOML value syntax (quoted string, boolean, number/date, array or inline table) so INI
// files with bare unquoted strings (e.g. `region = us-east-1`) are not labelled TOML.
const TOML_KV = /^\s*(?:"[^"\n]+"|'[^'\n]+'|[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\s*=\s*(?:["'\[{]|(?:true|false)(?:\s*(?:#.*)?$)|[+-]?\d)/i;

/**
 * Checked before JSON because TOML section headers ("[tool]") start with "[".
 * Requires the first non-comment line to be a [section] or key = value, and at least one of each.
 */
function toml(text: string, raw: string): Found | null {
  if (text[0] === '{') return null;
  const lines = text.split('\n');
  let hasSection = false;
  let hasKv = false;
  for (const lineRaw of lines) {
    const line = lineRaw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (TOML_SECTION.test(line)) hasSection = true;
    else if (TOML_KV.test(line)) hasKv = true;
    else if (!hasSection && !hasKv) return null;
    if (hasSection && hasKv) break;
  }
  if (!hasSection || !hasKv) return null;
  return {
    snippet: 'toml',
    label: 'TOML',
    offers: [{
      id: 'SWE-07',
      reason: 'A TOML document, to validate or convert to JSON or YAML',
      likely: true,
      handoff: { input: { text: raw }, options: { sourceFormat: 'toml', targetFormat: 'json' }, what: 'the pasted TOML' },
    }],
  };
}

const YAML_DOC = /^(?:---|\.\.\.)(?:\s.*)?$/;
const YAML_MAPPING = /^\s*(?:-\s+)?(?:"[^"\n]+"|'[^'\n]+'|[A-Za-z_][A-Za-z0-9_.-]*)\s*:(?:\s+.*|\s*)$/;
const YAML_SEQ_ITEM = /^\s*-\s+\S/;

function yaml(text: string, raw: string): Found | null {
  if (text[0] === '{' || text[0] === '[' || text[0] === '<') return null;
  const lines = text.split('\n');
  let contentLines = 0;
  let mappings = 0;
  let hasDocMarker = false;
  let hasTopLevel = false;
  let hasNestingOrSeq = false;
  let prevStructured = false;
  for (const lineRaw of lines) {
    const trimmed = lineRaw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    contentLines += 1;
    if (YAML_DOC.test(trimmed)) {
      hasDocMarker = true;
      prevStructured = true;
      continue;
    }
    if (YAML_MAPPING.test(lineRaw)) {
      mappings += 1;
      if (!/^\s/.test(lineRaw)) hasTopLevel = true;
      else hasNestingOrSeq = true;
      prevStructured = true;
      continue;
    }
    if (YAML_SEQ_ITEM.test(lineRaw)) {
      hasNestingOrSeq = true;
      prevStructured = true;
      continue;
    }
    if (prevStructured && /^\s{2,}\S/.test(lineRaw)) {
      hasNestingOrSeq = true;
      continue;
    }
    return null;
  }
  if (contentLines < 2 || (!hasTopLevel && !hasDocMarker)) return null;
  if (mappings < 2 && !(hasDocMarker && mappings >= 1)) return null;
  // Flat top-level `key: text` lines can also be HTTP headers or notes; only assert `likely: true`
  // when there is document structure (---, indentation, or sequence items).
  const likely = hasDocMarker || hasNestingOrSeq;
  return {
    snippet: 'yaml',
    label: 'YAML',
    offers: [
      {
        id: 'SWE-07',
        reason: 'A YAML document, to validate or convert to JSON or TOML',
        likely,
        handoff: { input: { text: raw }, options: { sourceFormat: 'yaml', targetFormat: 'json' }, what: 'the pasted YAML' },
      },
      {
        id: 'SWE-03',
        reason: 'A YAML document, to compare against another version',
        likely,
        handoff: { input: { before: raw, after: '' }, options: { format: 'yaml' }, what: 'the pasted YAML' },
      },
    ],
  };
}

/**
 * Multi-line NDJSON: two or more non-empty lines that each parse as a JSON object or array.
 * Checked before `json()` so valid NDJSON goes to the JSON Flattener instead of the JSON Formatter
 * (which fails on line 2). Pretty-printed JSON fails on line 1 (`{`) and falls through to `json()`.
 */
function ndjson(text: string, raw: string): Found | null {
  if (text[0] !== '{' && text[0] !== '[') return null;
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2) return null;
  const limit = Math.min(lines.length, MAX_LIST_LINES);
  for (let i = 0; i < limit; i += 1) {
    const line = lines[i]!;
    if (line[0] !== '{' && line[0] !== '[') return null;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null) return null;
    } catch {
      return null;
    }
  }
  return {
    snippet: 'ndjson',
    label: 'NDJSON',
    offers: [{
      id: 'DAT-05',
      reason: 'Newline-delimited JSON records, to flatten into CSV',
      likely: true,
      handoff: { input: { text: raw }, what: 'the pasted NDJSON' },
    }],
  };
}

function splitCsvRow(line: string): string[] | null {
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
    } else if (ch === '"' && cell.trim() === '') {
      quoted = true;
    } else if (ch === ',') {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (quoted) return null;
  cells.push(cell.trim());
  return cells;
}

/**
 * Comma-separated rows: at least 2 rows with the same column count (>= 2), and a header-like first
 * row so ordinary prose sentences that happen to contain commas never match.
 */
function csv(text: string, raw: string, whole: boolean): Found | null {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  if (lines.length < 2) return null;
  const header = splitCsvRow(lines[0]!);
  if (!header || header.length < 2) return null;
  if (!header.every((c) => c.length > 0 && c.length <= 64 && !/[.!?]$/.test(c) && c.split(/\s+/).length <= 4)) {
    return null;
  }
  const cols = header.length;
  const limit = Math.min(lines.length, MAX_LIST_LINES);
  for (let i = 1; i < limit; i += 1) {
    const row = splitCsvRow(lines[i]!);
    if (!row || row.length !== cols) return null;
  }
  const exact = whole && lines.length <= MAX_LIST_LINES;
  const likely = !exact || lines.length >= 3 || cols >= 3;
  return {
    snippet: 'csv',
    // When only a prefix or bounded row sample was inspected, never report a partial row count.
    label: exact ? `CSV (${lines.length} rows, ${cols} columns)` : 'CSV',
    offers: [
      {
        id: 'DAT-03',
        reason: exact
          ? `${lines.length} comma-separated rows, to inspect, filter or query locally`
          : 'Comma-separated rows, to inspect, filter or query locally',
        likely,
        handoff: { input: { text: raw }, what: 'the pasted CSV' },
      },
      {
        id: 'DAT-19',
        reason: 'Comma-separated rows, to check for CSV formatting and load issues',
        likely,
        handoff: { input: { text: raw }, what: 'the pasted CSV' },
      },
    ],
  };
}

/**
 * Last check of all: 3 or more non-empty lines that are each one short value with no spaces.
 * Offered as a guess (`likely: false`) so it never asserts intent over an arbitrary list.
 */
const ID_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,63}$/;

function idList(text: string, raw: string, whole: boolean): Found | null {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) return null;
  const limit = Math.min(lines.length, MAX_LIST_LINES);
  for (let i = 0; i < limit; i += 1) {
    if (!ID_TOKEN.test(lines[i]!)) return null;
  }
  const exact = whole && lines.length <= MAX_LIST_LINES;
  return {
    snippet: 'id-list',
    label: exact ? `List of ${lines.length} values` : 'List of values',
    offers: [{
      id: 'DAT-21',
      reason: exact
        ? `${lines.length} values, one per line, to compare or turn into a SQL IN list`
        : 'Values, one per line, to compare or turn into a SQL IN list',
      likely: false,
      handoff: { input: { listA: raw, listB: '' }, what: 'the pasted list' },
    }],
  };
}

// --- JSON and SQL -------------------------------------------------------------------------------

function json(text: string, raw: string, whole: boolean): Found | null {
  if (text[0] !== '{' && text[0] !== '[') return null;
  let parses = false;
  if (whole) {
    try {
      JSON.parse(text);
      parses = true;
    } catch {
      // Starts like JSON but isn't: still offered, and the formatter says where it breaks.
    }
  }
  return {
    snippet: 'json',
    label: parses ? 'JSON' : 'Text that starts like JSON',
    offers: [{
      id: 'DAT-02',
      reason: parses ? 'A JSON document, to format or minify' : 'Starts like JSON: the formatter shows where it breaks',
      likely: parses,
      handoff: { input: { text: raw }, what: 'the pasted JSON' },
    }],
  };
}

/** Leading whitespace, "-- line" and "/* block *\/" comments, as a prefix to skip. */
const SQL_LEAD = /^(?:\s|--[^\n]*|\/\*[\s\S]*?\*\/)*/;
const SQL_START = /^(?:select|with|insert|update|delete|merge|create|alter|drop|truncate|explain|describe|show|values|copy|pivot|unpivot|from)\b/i;
/** Words or marks that make a statement read as SQL rather than prose that starts with "Select". */
const SQL_SHAPE = /\b(?:from|join|where|group\s+by|order\s+by|into|set|table|values|limit|union|having)\b|[;*()=]|\b\w+\.\w+\b/i;

function sql(text: string, raw: string): Found | null {
  const body = text.slice(SQL_LEAD.exec(text)?.[0].length ?? 0);
  const start = SQL_START.exec(body);
  if (!start) return null;
  const likely = SQL_SHAPE.test(body.slice(start[0].length, start[0].length + PREFIX_CHARS));
  return {
    snippet: 'sql',
    label: `SQL (${start[0].toUpperCase()} …)`,
    offers: [{
      id: 'SQL-04',
      reason: likely ? `A SQL statement starting with ${start[0].toUpperCase()}` : `Starts with ${start[0].toUpperCase()}, which may be SQL`,
      likely,
      handoff: { input: { sql: raw }, what: 'the pasted SQL' },
    }],
  };
}

// --- Detection ----------------------------------------------------------------------------------

/** The hand-off record's size in UTF-8 bytes, as sendHandoff measures it. */
function handoffBytes(id: string, payload: HandoffPayload): number {
  const record = { v: 1, from: PASTE_SOURCE, to: id, at: Date.now(), ...payload };
  return new TextEncoder().encode(JSON.stringify(record)).byteLength;
}

/**
 * The tools that can open a pasted snippet, best first. The text is trimmed; a paste longer than
 * MAX_PASTE_CHARS is only checked for the start of JSON or SQL, and its candidates are tooLarge.
 * A snippet has one kind: the matchers run in order and the first that matches wins, so
 * "*\/5 * * * *" is cron, never SQL, and "1700000000" is a number, never JSON.
 */
/** Drops the trailing partial line from a prefix slice so line-based matchers only see complete lines. */
function completeLines(prefix: string): string {
  const lastNl = prefix.lastIndexOf('\n');
  return lastNl < 0 ? '' : prefix.slice(0, lastNl).trim();
}

export function detectPaste(pasted: string): PasteDetection {
  // Normalise line endings and trim for detection, while passing `pasted` unchanged to content tools.
  const whole = pasted.length <= MAX_PASTE_CHARS;
  const slice = (whole ? pasted : pasted.slice(0, SAMPLE_CHARS)).replace(/\r\n?/g, '\n');
  const text = slice.trim();
  if (text === '') return { kind: 'empty' };
  const prefix = whole ? text : completeLines(slice);
  const found = whole
    ? (jwt(text)
      ?? arn(text)
      ?? uuid(text)
      ?? hash(text)
      ?? cron(text)
      ?? ip(text)
      ?? instant(text)
      ?? epoch(text)
      ?? toml(text, pasted)
      ?? ndjson(text, pasted)
      ?? json(text, pasted, true)
      ?? sql(text, pasted)
      ?? pastedTable(pasted)
      ?? yaml(text, pasted)
      ?? csv(text, pasted, true)
      ?? idList(text, pasted, true))
    : (toml(text, pasted)
      ?? (prefix ? ndjson(prefix, pasted) : null)
      ?? json(text, pasted, false)
      ?? sql(text, pasted)
      ?? (prefix ? yaml(prefix, pasted) : null)
      ?? (prefix ? csv(prefix, pasted, false) : null)
      ?? (prefix ? idList(prefix, pasted, false) : null));
  if (!found) return { kind: 'unknown' };
  const candidates = found.offers
    .map((o): PasteCandidate => {
      const tooLarge = !whole || handoffBytes(o.id, o.handoff) > MAX_HANDOFF_BYTES;
      // A paste that can't be passed on carries none of its text.
      return tooLarge ? { ...o, tooLarge, handoff: o.handoff.what ? { what: o.handoff.what } : {} } : { ...o, tooLarge };
    })
    // Stable: likely matches first, then the order the matcher gave.
    .sort((a, b) => Number(b.likely) - Number(a.likely));
  return { kind: 'match', snippet: found.snippet, label: found.label, candidates };
}

/** Shared with Paste to Table. Avoid guessing a table from arbitrary prose or a lone pipe. */
export function detectTableFormat(pasted: string): 'html' | 'tsv' | 'markdown' | 'terminal' | null {
  const text = pasted.slice(0, 8192).replace(/\r\n?/g, '\n');
  if (/<(?:table|tr)\b/i.test(text) && text.trimStart().startsWith('<')) return 'html';
  const lines = text.split('\n').filter(line => line.trim());
  // A single tab or a run of leading tabs can be indentation. Require a second
  // row and at least one delimiter after a nonempty field. Keep empty edge cells.
  if (lines.length >= 2 && lines[0]?.includes('\t') && lines.some(line => /[^\t]\t/.test(line))) return 'tsv';
  const second = lines[1]?.trim() ?? '';
  if (lines[0]?.includes('|') && second.includes('|') &&
    second.replace(/^\||\|$/g, '').split('|').every(cell => /^:?-{1,}:?$/.test(cell.trim()))) return 'markdown';
  if (lines.some(line => /^\s*[+┌╔╭┏][-─═━+┬┳╦]+[+┐╗╮┓]\s*$/.test(line)) ||
      (second.includes('+') && /^[-+]+$/.test(second)) ||
      // A dash-only underline also introduces YAML documents and Markdown headings.
      (/^-{3,}$/.test(second) && lines.length > 2 &&
        (/^\(\d+ rows?\)$/i.test(lines.at(-1)!.trim()) ||
          (second.length >= 4 && /^ .+ $/.test(lines[0]!) && lines[0]!.length === second.length)))) return 'terminal';
  return null;
}

function pastedTable(raw: string): Found | null {
  const format = detectTableFormat(raw);
  if (!format) return null;
  return {
    snippet: 'table',
    label: 'Pasted table',
    offers: [{
      id: 'DAT-20', likely: true, reason: 'Convert a ' + format.toUpperCase() + ' table',
      handoff: { input: { text: raw }, what: 'the pasted table' },
    }],
  };
}
