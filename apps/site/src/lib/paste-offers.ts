/**
 * Paste anywhere (issue #7): which live tools the home page and Quick-Open offer for a pasted
 * snippet, and what they say about it. Detection itself is @dataopskit/core/detect-text; this file
 * only decides which of its candidates can be opened here, and how. Built into each page as data,
 * so the paste scripts load no tool code.
 */
import { PASTE_SOURCE, type PasteCandidate, type PasteDetection } from '@dataopskit/core/detect-text';
import { MAX_HANDOFF_BYTES } from '@dataopskit/core/handoff';
import type { ToolDef } from '@dataopskit/core';
import { FLATTENER_ID, formatSize, looksNested } from './home-drop.ts';

/**
 * Tools whose own page reads a paste through the sessionStorage hand-off (takeHandoff), fills its
 * form and waits for the user, with a #state= link winning over it. paste-offers.test.ts checks that
 * each one's UI calls takeHandoff.
 */
export const PASTE_RECEIVERS: ReadonlySet<string> = new Set([
  'CLD-03',
  'DAT-02',
  'DAT-20',
  'NET-01',
  'NET-02',
  'NET-03',
  'ORC-01',
  'ORC-02',
  'ORC-03',
  'ORC-04',
  'SQL-04',
]);

/**
 * Tools the home page opens in place with the paste, as it does a dropped file, so the paste is
 * never put in browser storage: those whose input is never stored (shareInput "never"), and tools
 * whose input limit runs far past what the 16 KiB hand-off carries (DAT-05, DAT-20). Elsewhere
 * they are offered as a plain link to the tool, without the paste.
 */
export const PASTE_IN_PLACE: ReadonlySet<string> = new Set([
  'IDN-01',
  FLATTENER_ID,
  'SWE-07',
  'SWE-03',
  'SWE-04',
  'DAT-20',
  'DAT-21',
  'DAT-03',
  'DAT-19',
]);

/** In-place tools that read files only: their own page has no field to paste into. */
export const PASTE_AS_FILE: ReadonlySet<string> = new Set(['DAT-03', 'DAT-19']);

const JWT_TOKEN = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
const JWT_BEARER = /^(?:authorization:\s*)?bearer\s+/i;

/**
 * Extracts a bare compact JWT from a pasted string (stripping optional whitespace and
 * "Bearer " / "Authorization: Bearer " prefixes), or returns null if it is not a whole JWT.
 */
export function stripJwtPaste(raw: string): string | null {
  const trimmed = raw.trim();
  const bearer = JWT_BEARER.exec(trimmed);
  const token = bearer ? trimmed.slice(bearer[0].length).trim() : trimmed;
  return JWT_TOKEN.test(token) ? token : null;
}

/** True when `text` exceeds a tool's UTF-8 byte limit (`ToolDef.limits.maxInputBytes`). */
export function exceedsToolLimit(text: string, maxInputBytes: number | undefined): boolean {
  if (maxInputBytes === undefined) return false;
  if (text.length > maxInputBytes) return true;
  return new TextEncoder().encode(text).byteLength > maxInputBytes;
}

/**
 * Resolves the paste byte limit for an in-place tool. File-only tools that declare per-format
 * limits in `detects` (like DAT-03's 256 MiB CSV limit vs 512 MiB Parquet limit) use their `.csv`
 * limit rather than the overall maximum (#226).
 */
function pasteMaxInputBytes(t: ToolDef<unknown, unknown, unknown>): number | undefined {
  if (!PASTE_IN_PLACE.has(t.id)) return undefined;
  if (PASTE_AS_FILE.has(t.id) && t.detects?.length) {
    const csvLimit = t.detects.find((m) => m.extensions?.includes('.csv'))?.maxInputBytes;
    if (csvLimit !== undefined) return csvLimit;
  }
  return t.limits.maxInputBytes;
}

export interface PasteTool {
  id: string;
  name: string;
  slug: string;
  /** True when the home page opens this tool in place with the paste. */
  inPlace: boolean;
  /** True when an in-place tool's own page also accepts bounded Quick-Open hand-offs. */
  handoff?: boolean;
  /** The tool's input limit in bytes, for a tool opened in place (ToolDef.limits.maxInputBytes). */
  maxInputBytes?: number;
}

/** The live tools a paste can open, in registry order. */
export function pasteCatalog(tools: readonly ToolDef<unknown, unknown, unknown>[]): PasteTool[] {
  return tools.flatMap((t) => {
    const inPlace = PASTE_IN_PLACE.has(t.id);
    const canHandoff = PASTE_RECEIVERS.has(t.id) && t.shareInput !== 'never';
    if (!inPlace && !canHandoff) return [];
    const max = pasteMaxInputBytes(t);
    return [{
      id: t.id,
      name: t.name,
      slug: t.slug,
      inPlace,
      ...(inPlace && canHandoff ? { handoff: true } : {}),
      ...(max !== undefined ? { maxInputBytes: max } : {}),
    }];
  });
}

/**
 * Recognises bounded whole JWTs above detectPaste's 16 KiB cap on Home, up to IDN-01's own limit
 * (128 KiB), so large valid tokens open in place without ever touching browser storage (#226).
 */
export function withHomeJwt(d: PasteDetection, text: string, tool: PasteTool | undefined): PasteDetection {
  if (d.kind !== 'unknown' || !tool || !tool.inPlace) return d;
  if (exceedsToolLimit(text, tool.maxInputBytes)) return d;
  const trimmed = text.trim();
  const bearer = JWT_BEARER.test(trimmed);
  if (!stripJwtPaste(trimmed)) return d;
  return {
    kind: 'match',
    snippet: 'jwt',
    label: 'JWT',
    candidates: [{
      id: tool.id,
      reason: bearer ? 'A bearer token: a JWT after "Bearer"' : 'A JWT: three base64url parts, the header a JSON object',
      likely: true,
      tooLarge: false,
      // Never put the token in handoff: Home recovers the cleaned token from rawText in memory.
      handoff: { what: 'the pasted JWT' },
    }],
  };
}

/** True when the text is one JSON value. */
function parses(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Adds the JSON Flattener to the offers for pasted JSON or NDJSON whose records nest (#153), first,
 * since flattening is what nested records most need. detectPaste reads JSON only as far as the
 * hand-off can carry it, so this reads the whole paste, as the Flattener would: one JSON document,
 * or NDJSON when that fails and the first line with content parses. A paste over the tool's limit,
 * flat records, or text that is neither is left as it was. Only for Home, which opens it in place.
 */
export function withFlattener(d: PasteDetection, text: string, tool: PasteTool | undefined): PasteDetection {
  if (d.kind !== 'match' || !tool || !tool.inPlace) return d;
  const max = tool.maxInputBytes;
  const fits =
    max === undefined ||
    (text.length <= max && new TextEncoder().encode(text).byteLength <= max);
  if (d.snippet === 'ndjson') {
    if (!fits) return d;
    const flatten: PasteCandidate = {
      id: tool.id,
      reason: 'Newline-delimited JSON records, to flatten into CSV',
      likely: true,
      tooLarge: false,
      handoff: { input: { text }, what: 'the pasted NDJSON' },
    };
    return { ...d, candidates: [flatten, ...d.candidates.filter((c) => c.id !== tool.id)] };
  }
  if (d.snippet !== 'json') return d;
  if (!fits || !looksNested(text)) return d;
  let label: string;
  if (parses(text)) label = 'JSON';
  else if (parses(text.split(/\r\n?|\n/).find((line) => line.trim()) ?? '')) label = 'NDJSON';
  else return d;
  const flatten: PasteCandidate = {
    id: tool.id,
    reason: `${label} with nested records, to flatten into CSV`,
    likely: true,
    tooLarge: false,
    // Never sent through storage: Home wraps it in a File for the tool it mounts in place.
    handoff: { input: { text }, what: `the pasted ${label}` },
  };
  return { ...d, label, candidates: [flatten, ...d.candidates.filter((c) => c.id !== tool.id)] };
}

/** What the tools here read, for the message when a paste matches none of them. */
export const PASTE_KINDS_TEXT =
  'a JWT, AWS ARN, UUID or SHA hash, cron expression, Unix or ISO time, IP address or CIDR, JSON, YAML, TOML, SQL, CSV, table or list of IDs';

const TSV_SAMPLE_CHARS = MAX_HANDOFF_BYTES;
const TSV_MAX_SCAN_CHARS = 256 * 1024;
const TSV_SAMPLE_ROWS = 200;

/**
 * True when a bounded prefix of `pasted` parses as at least 2 rectangular tab-separated rows
 * (2+ columns), handling Excel-style quoted cells with embedded line breaks. Scans beyond 16 KiB
 * up to `maxScanChars` when wide rows mean fewer than 2 rows fit in the first 16 KiB, counts a
 * complete final row at EOF, and accepts bounded 2-row evidence when an oversized second row runs
 * past the scan cap. Rejects tab-indented code and logs by requiring a non-empty cell before a tab.
 */
export function looksLikeLargeTsv(pasted: string, maxScanChars = TSV_MAX_SCAN_CHARS): boolean {
  const limit = Math.max(TSV_SAMPLE_CHARS, maxScanChars);
  const truncated = pasted.length > limit;
  const sample = pasted.slice(0, limit).replace(/\r\n?/g, '\n').replace(/^\n+/, '');
  if (!sample.includes('\t')) return false;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  let i = 0;
  for (; i < sample.length && rows.length < TSV_SAMPLE_ROWS; i += 1) {
    const c = sample[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (sample[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === '\t' || c === '\n') {
      row.push(cell);
      cell = '';
      closed = false;
      if (c === '\n') {
        rows.push(row);
        row = [];
        if (rows.length >= 2 && i + 1 >= TSV_SAMPLE_CHARS) {
          i += 1;
          break;
        }
      }
    } else if (closed) {
      return false;
    } else if (c === '"' && cell === '') {
      quoted = true;
    } else {
      cell += c;
    }
  }
  if (!truncated && i === sample.length) {
    if (quoted) return false;
    if (row.length > 0 || cell !== '') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    }
  }
  if (rows.length >= 2) {
    const width = rows[0]!.length;
    if (width < 2) return false;
    if (!rows.every((r) => r.length === width)) return false;
    // Require at least one non-empty cell before a tab so tab-indented code/logs never match.
    return rows.some((r) => r.slice(0, -1).some((c) => c.trim() !== ''));
  }
  // Oversized wide row: row 0 completed with >= 2 columns and row 1 is still running at the scan cap.
  if (truncated && rows.length === 1) {
    const width = rows[0]!.length;
    if (width < 2) return false;
    if (row.length < 1 || row.length >= width) return false;
    return rows[0]!.slice(0, -1).some((c) => c.trim() !== '') || row.some((c) => c.trim() !== '');
  }
  return false;
}

/** True when the full JSON-encoded sessionStorage hand-off record fits within MAX_HANDOFF_BYTES. */
function fitsHandoff(id: string, text: string, what: string): boolean {
  if (text.length > MAX_HANDOFF_BYTES) return false;
  const record = { v: 1, from: PASTE_SOURCE, to: id, at: Date.now(), input: { text }, what };
  return new TextEncoder().encode(JSON.stringify(record)).byteLength <= MAX_HANDOFF_BYTES;
}

/**
 * Recognises tab-separated spreadsheet pastes missed by detectPaste (above 16 KiB, or smaller TSVs
 * whose first cell contains a quoted line break) for Paste to Table (DAT-20).
 */
export function withLargeTable(d: PasteDetection, text: string, tool: PasteTool | undefined): PasteDetection {
  if (!tool) return d;
  const fallbackMatch =
    d.kind === 'match' &&
    text.length > MAX_HANDOFF_BYTES &&
    (d.snippet === 'csv' || d.snippet === 'yaml' || d.snippet === 'id-list');
  if (d.kind !== 'unknown' && !fallbackMatch) return d;
  if (!looksLikeLargeTsv(text, tool.maxInputBytes)) return d;
  const what = 'the pasted table';
  const tooLarge = !fitsHandoff(tool.id, text, what);
  return {
    kind: 'match',
    snippet: 'table',
    label: 'Pasted table',
    candidates: [{
      id: tool.id,
      reason: 'Convert a TSV table',
      likely: true,
      tooLarge,
      handoff: tooLarge ? { what } : { input: { text }, what },
    }],
  };
}

/** Explanation appended to an offer when a paste exceeds its limit. */
export function tooLargeNote(
  tool: PasteTool,
  opts: { overToolLimit?: boolean; inQuickOpen?: boolean } = {},
): string {
  if (PASTE_AS_FILE.has(tool.id)) {
    return tool.maxInputBytes !== undefined
      ? `. Over this tool's ${formatSize(tool.maxInputBytes)} limit: split the file into smaller parts first.`
      : '. Too large for this tool: split the file into smaller parts first.';
  }
  if (opts.overToolLimit && tool.maxInputBytes !== undefined) {
    return `. Over this tool's ${formatSize(tool.maxInputBytes)} limit: paste a smaller slice or split the table.`;
  }
  if (opts.inQuickOpen && tool.id === 'DAT-20') {
    const limit = tool.maxInputBytes !== undefined ? ` (up to ${formatSize(tool.maxInputBytes)})` : '';
    return `. Too large to pass from Quick-Open${limit}: paste it on the home page or in ${tool.name}.`;
  }
  return '. Too large to pass on: paste it there.';
}

/** The status line for a paste, given how many tools it can be opened in. Never repeats the paste. */
export function pasteStatus(
  d: PasteDetection,
  offered: number,
  tooLarge: number,
  opts: { csvHomeOnly?: boolean; overLimitBytes?: number; overLimitTool?: string; quickOpenHomeHint?: boolean } = {},
): string {
  if (d.kind === 'match' && opts.csvHomeOnly) {
    const intro = d.candidates.every((c) => !c.likely) ? `This may be ${d.label}.` : `Pasted text: ${d.label}.`;
    return `${intro} Paste CSV on the home page, or save it as a file to open in a CSV tool.`;
  }
  if (d.kind !== 'match' || offered === 0) {
    return `No tool here recognizes that paste. Try ${PASTE_KINDS_TEXT}.`;
  }
  if (tooLarge === offered) {
    if (d.snippet === 'csv') {
      return `Pasted text: ${d.label}. It exceeds the CSV tools' size limits; split the file into smaller parts before opening it.`;
    }
    if (opts.overLimitBytes !== undefined && opts.overLimitTool) {
      return `Pasted text: ${d.label}. It exceeds ${opts.overLimitTool}'s ${formatSize(opts.overLimitBytes)} limit; paste a smaller slice or split it first.`;
    }
    if (opts.quickOpenHomeHint) {
      return `Pasted text: ${d.label}. It is too large to pass from Quick-Open; paste it on the home page or open the tool and paste it there.`;
    }
    return `Pasted text: ${d.label}. It is too large to pass on, so open the tool and paste it there.`;
  }
  const usable = offered - tooLarge;
  const uncertain =
    (d.snippet === 'csv' || d.snippet === 'hash' || d.snippet === 'yaml') &&
    d.candidates.every((c) => !c.likely);
  const intro = uncertain
    ? `This may be ${d.snippet === 'hash' ? `a ${d.label}` : d.label}.`
    : `Pasted text: ${d.label}.`;
  if (d.snippet === 'csv') {
    return `${intro} Open it in ${usable === 1 ? 'the tool' : 'a tool'} below, which reads it right away.`;
  }
  return `${intro} Open it in ${usable === 1 ? 'the tool' : 'a tool'} below; nothing runs until you run it there.`;
}
