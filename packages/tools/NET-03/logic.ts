import type { Diagnostic, ToolResult } from '@dataopskit/core';
import { parseIpv4 } from '@dataopskit/tool-net-01/logic';

/**
 * NET-03 CIDR overlap and VPC subnet planner. Pure TypeScript, no DOM.
 * All address maths uses BigInt, so IPv4 and IPv6 share one code path and nothing is rounded.
 * Output carries counts as decimal strings: BigInt cannot go through JSON.stringify.
 */

// ---------------------------------------------------------------------------------------------
// Limits. A giant paste must not freeze the tab: every loop below is bounded by these.
// ---------------------------------------------------------------------------------------------

/** Characters in the CIDR list (overlap and aggregate). */
export const MAX_LIST_CHARS = 100_000;
/** Lines in the CIDR list, blank lines and comments included. */
export const MAX_LIST_LINES = 2_000;
/** Characters on one line. */
export const MAX_LINE_CHARS = 256;
/** Characters in the host requirements box (split by host count). */
export const MAX_HOSTS_CHARS = 20_000;
/** Host requirement lines. */
export const MAX_HOST_LINES = 256;
/** Characters in the block to split. */
export const MAX_BLOCK_CHARS = 256;
/** Overlapping pairs listed. More are counted but not listed. */
export const MAX_PAIRS_LISTED = 1_000;
/** Subnets listed by a split. More are counted but not listed. */
export const MAX_SUBNETS_LISTED = 1_024;
/** The largest N for "split into N equal subnets". */
export const MAX_SPLIT_COUNT = 1_024;
/** Line errors and warnings reported one by one; the rest are summarized. */
export const MAX_LINE_DIAGNOSTICS = 50;
/** Labels longer than this are cut. */
export const MAX_LABEL_CHARS = 64;

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export type Family = 4 | 6;
export type Mode = 'overlap' | 'split' | 'aggregate';
export type SplitBy = 'count' | 'prefix' | 'hosts';
export type Cloud = 'none' | 'aws' | 'azure' | 'gcp';

export interface Net03Input {
  /** One CIDR, range or address per line, with an optional label (overlap and aggregate). */
  list: string;
  /** The block to split (split mode). */
  block: string;
  /** One host requirement per line: a count and an optional label (split by hosts). */
  hosts: string;
}

export interface Net03Options {
  mode: Mode;
  splitBy: SplitBy;
  /** N equal subnets (split by count). */
  count: number;
  /** Target prefix length (split by prefix). */
  prefix: number;
  /** Whose reserved addresses to deduct from usable hosts (split). */
  cloud: Cloud;
  /** Treat host bits set in a CIDR (10.0.0.1/24) as an error instead of a warning. */
  strictHostBits: boolean;
}

export interface EntryRef {
  line: number;
  label: string;
  /** Canonical text: a CIDR, a range "a-b" or a single address. */
  text: string;
}

export interface ParsedEntry extends EntryRef {
  family: Family;
  kind: 'cidr' | 'range' | 'address';
  /** First address, as canonical text. */
  first: string;
  /** Last address, as canonical text. */
  last: string;
  /** Number of addresses, as a decimal string. */
  size: string;
}

export type OverlapRelation = 'duplicate' | 'a-contains-b' | 'b-contains-a' | 'partial';

export interface OverlapPair {
  a: EntryRef;
  b: EntryRef;
  relation: OverlapRelation;
  /** The shared addresses: a CIDR when they form one, else a range "first-last". */
  overlap: string;
  /** Number of shared addresses, as a decimal string. */
  overlapSize: string;
  /** A sentence such as "Line 1 (vpc-prod) contains line 3 (app-a)". */
  summary: string;
}

export interface OverlapOutput {
  mode: 'overlap';
  entries: ParsedEntry[];
  ipv4Count: number;
  ipv6Count: number;
  /** Overlapping pairs, including duplicates. */
  pairCount: number;
  duplicateCount: number;
  containmentCount: number;
  partialCount: number;
  pairs: OverlapPair[];
  /** True when more pairs exist than are listed. */
  pairsTruncated: boolean;
}

export interface AggregateOutput {
  mode: 'aggregate';
  inputCount: number;
  ipv4: string[];
  ipv6: string[];
  outputCount: number;
  ipv4Addresses: string;
  ipv6Addresses: string;
  /** Input entries already covered by earlier entries (duplicates and nested blocks). */
  redundantCount: number;
}

export interface PlannedSubnet {
  index: number;
  label: string;
  cidr: string;
  first: string;
  last: string;
  /** Total addresses, as a decimal string. */
  size: string;
  /** Host bits: size is 2^sizeBits. */
  sizeBits: number;
  /** Usable addresses under the selected reservation model, as a decimal string. */
  usable: string;
  /** Hosts asked for (split by hosts), as a decimal string. */
  requested: string | null;
}

export interface SplitOutput {
  mode: 'split';
  family: Family;
  block: string;
  blockSize: string;
  splitBy: SplitBy;
  cloud: Cloud;
  /** How usable hosts were counted, in words. */
  usableRule: string;
  /** Subnet prefix length (count and prefix splits; null for host plans, which mix sizes). */
  subnetPrefix: number | null;
  /** Number of subnets produced, as a decimal string. It can exceed the number listed. */
  subnetCount: string;
  subnets: PlannedSubnet[];
  subnetsTruncated: boolean;
  usedAddresses: string;
  unusedAddresses: string;
  /** The space left over, as the fewest CIDRs. */
  unused: string[];
}

export type Net03Output = OverlapOutput | AggregateOutput | SplitOutput;

// ---------------------------------------------------------------------------------------------
// Address parsing and formatting
// ---------------------------------------------------------------------------------------------

export const FAMILY_BITS: Record<Family, number> = { 4: 32, 6: 128 };

function maxValue(family: Family): bigint {
  return (1n << BigInt(FAMILY_BITS[family])) - 1n;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

const HEX_GROUP = /^[0-9a-fA-F]{1,4}$/;

export interface Address {
  family: Family;
  value: bigint;
}

function parseV4(raw: string): Parsed<bigint> {
  const parsed = parseIpv4(raw);
  if (!parsed.ok) {
    return { ok: false, code: parsed.diagnostic.code, message: `"${raw}": ${parsed.diagnostic.message}` };
  }
  return { ok: true, value: BigInt(parsed.value) };
}

/** Parses IPv6 text (RFC 4291 §2.2): full, "::"-compressed and embedded-IPv4 forms. Zone IDs are refused. */
export function parseIpv6(raw: string): Parsed<bigint> {
  const bad = (message: string): Parsed<bigint> => ({ ok: false, code: 'INVALID_IPV6', message: `"${raw}": ${message}` });
  if (raw.includes('%')) {
    return {
      ok: false,
      code: 'IPV6_ZONE_ID',
      message: `"${raw}": zone IDs such as %eth0 name a local interface and are not part of an address range. Remove the zone ID.`,
    };
  }
  if (raw.startsWith('[') || raw.endsWith(']')) return bad('remove the square brackets.');
  if (!/^[0-9a-fA-F:.]+$/.test(raw)) return bad('use hexadecimal groups separated by colons.');
  const doubles = raw.split('::').length - 1;
  if (doubles > 1) return bad('"::" may appear only once.');
  if (raw.includes(':::')) return bad('too many colons in a row.');

  const toGroups = (part: string, isTail: boolean): number[] | string => {
    if (part === '') return [];
    const pieces = part.split(':');
    const groups: number[] = [];
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (piece.includes('.')) {
        if (!isTail || i !== pieces.length - 1) return 'an embedded IPv4 address may appear only at the end.';
        const v4 = parseIpv4(piece);
        if (!v4.ok) return `the embedded IPv4 address "${piece}" is not valid.`;
        groups.push(Math.floor(v4.value / 65536), v4.value % 65536);
      } else if (!HEX_GROUP.test(piece)) {
        return piece === '' ? 'empty group (a single ":" at the start or end?).' : `"${piece}" is not a 1 to 4 digit hex group.`;
      } else {
        groups.push(parseInt(piece, 16));
      }
    }
    return groups;
  };

  let groups: number[];
  if (doubles === 1) {
    const [headText, tailText] = raw.split('::') as [string, string];
    const head = toGroups(headText, false);
    if (typeof head === 'string') return bad(head);
    const tail = toGroups(tailText, true);
    if (typeof tail === 'string') return bad(tail);
    if (head.length + tail.length > 7) return bad('too many groups for "::" to stand for any zeros.');
    groups = [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
  } else {
    const all = toGroups(raw, true);
    if (typeof all === 'string') return bad(all);
    if (all.length !== 8) return bad(`expected 8 groups, found ${all.length}. Use "::" to compress zeros.`);
    groups = all;
  }
  let value = 0n;
  for (const g of groups) value = (value << 16n) | BigInt(g);
  return { ok: true, value };
}

const ZONE_ID_MESSAGE = 'zone IDs such as %eth0 name a local interface and are not part of an address range. Remove the zone ID.';

export function parseAddress(raw: string): Parsed<Address> {
  if (raw === '') return { ok: false, code: 'EMPTY_ADDRESS', message: 'Missing address.' };
  if (raw.includes('%')) return { ok: false, code: 'IPV6_ZONE_ID', message: `"${raw}": ${ZONE_ID_MESSAGE}` };
  if (!/^[0-9a-fA-F:.%[\]]+$/.test(raw)) {
    return { ok: false, code: 'NOT_AN_ADDRESS', message: `"${raw}" is not an IP address, CIDR or range.` };
  }
  const family: Family = raw.includes(':') ? 6 : 4;
  const parsed = family === 6 ? parseIpv6(raw) : parseV4(raw);
  if (!parsed.ok) return parsed;
  return { ok: true, value: { family, value: parsed.value } };
}

function formatV4(value: bigint): string {
  return [24n, 16n, 8n, 0n].map((s) => String((value >> s) & 255n)).join('.');
}

/**
 * Canonical IPv6 text (RFC 5952 §4): lower case, no leading zeros, "::" for the longest run of
 * two or more zero groups (the first run on a tie). IPv4-mapped addresses (::ffff:0:0/96) use
 * the mixed notation RFC 5952 §5 recommends.
 */
export function formatIpv6(value: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) groups.push(Number((value >> BigInt(i * 16)) & 0xffffn));
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return `::ffff:${formatV4(value & 0xffffffffn)}`;
  }
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestLen < 2) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLen).join(':')}`;
}

export function formatAddress(family: Family, value: bigint): string {
  return family === 4 ? formatV4(value) : formatIpv6(value);
}

function formatCidr(family: Family, start: bigint, prefix: number): string {
  return `${formatAddress(family, start)}/${prefix}`;
}

function bitLength(n: bigint): number {
  return n === 0n ? 0 : n.toString(2).length;
}

/** Number of addresses in a prefix. */
function blockSize(family: Family, prefix: number): bigint {
  return 1n << BigInt(FAMILY_BITS[family] - prefix);
}

export interface Cidr {
  family: Family;
  /** The network address. */
  start: bigint;
  end: bigint;
  prefix: number;
  /** The address as written, before host bits were cleared. */
  input: bigint;
  hostBitsSet: boolean;
}

const PREFIX_TEXT = /^(0|[1-9]\d{0,2})$/;

export function parseCidr(raw: string): Parsed<Cidr> {
  if (raw.includes('%')) return { ok: false, code: 'IPV6_ZONE_ID', message: `"${raw}": ${ZONE_ID_MESSAGE}` };
  const slash = raw.indexOf('/');
  if (slash < 0 || raw.indexOf('/', slash + 1) >= 0) {
    return { ok: false, code: 'INVALID_CIDR', message: `"${raw}": use address/prefix, for example 10.0.0.0/16 or 2001:db8::/48.` };
  }
  const addrText = raw.slice(0, slash);
  const prefixText = raw.slice(slash + 1);
  const addr = parseAddress(addrText);
  if (!addr.ok) return addr;
  const { family, value } = addr.value;
  const bits = FAMILY_BITS[family];
  if (!PREFIX_TEXT.test(prefixText) || Number(prefixText) > bits) {
    return {
      ok: false,
      code: 'INVALID_PREFIX',
      message: `"${raw}": the prefix length must be a whole number from 0 to ${bits} for IPv${family}.`,
    };
  }
  const prefix = Number(prefixText);
  const size = blockSize(family, prefix);
  const start = value & ~(size - 1n) & maxValue(family);
  return {
    ok: true,
    value: { family, start, end: start + size - 1n, prefix, input: value, hostBitsSet: start !== value },
  };
}

/** Splits an inclusive range into the fewest aligned CIDRs that cover exactly it. */
export function rangeToCidrs(family: Family, start: bigint, end: bigint): string[] {
  const bits = FAMILY_BITS[family];
  const out: string[] = [];
  let cursor = start;
  while (cursor <= end) {
    // The largest aligned block starting at cursor: limited by cursor's lowest set bit.
    const alignBits = cursor === 0n ? bits : bitLength(cursor & -cursor) - 1;
    const remainingBits = bitLength(end - cursor + 1n) - 1;
    const hostBits = Math.min(alignBits, remainingBits);
    out.push(formatCidr(family, cursor, bits - hostBits));
    cursor += 1n << BigInt(hostBits);
  }
  return out;
}

/** CIDR text if the range is exactly one aligned block, else "first-last". */
function rangeText(family: Family, start: bigint, end: bigint): string {
  const cidrs = rangeToCidrs(family, start, end);
  if (cidrs.length === 1) return cidrs[0]!;
  return `${formatAddress(family, start)}-${formatAddress(family, end)}`;
}

// ---------------------------------------------------------------------------------------------
// List parsing
// ---------------------------------------------------------------------------------------------

interface Entry extends ParsedEntry {
  start: bigint;
  end: bigint;
}

interface LineMessage {
  code: string;
  message: string;
}

interface Collected {
  /** Sorted by line before reporting. */
  errors: LineMessage[];
  warnings: string[];
}

/** Collects per-line messages, keeping the first MAX_LINE_DIAGNOSTICS of each kind. */
function lineDiagnostics(collected: Collected, path: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  const add = (level: 'error' | 'warning', list: LineMessage[]) => {
    for (const { code, message } of list.slice(0, MAX_LINE_DIAGNOSTICS)) out.push({ level, code, path, message });
    if (list.length > MAX_LINE_DIAGNOSTICS) {
      out.push({
        level,
        code: level === 'error' ? 'INVALID_LINE' : 'HOST_BITS_SET',
        path,
        message: `…and ${list.length - MAX_LINE_DIAGNOSTICS} more ${level === 'error' ? 'invalid lines' : 'warnings'}.`,
      });
    }
  };
  add('error', [...collected.errors].sort((a, b) => lineNumberOf(a.message) - lineNumberOf(b.message)));
  add('warning', collected.warnings.map((message) => ({ code: 'HOST_BITS_SET', message })));
  return out;
}

function stripComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '#' && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
  }
  return line;
}

function tokenize(line: string): string[] {
  const tokens = line
    .split(/[\s,;]+/)
    .map((t) => t.replace(/^["'`]+|["'`]+$/g, ''))
    .filter((t) => t !== '' && t !== '=' && t !== ':' && t !== '|');
  // "10.0.0.5 - 10.0.0.20" is one range, not an address and a label.
  for (let i = 0; i + 2 < tokens.length; i++) {
    if (tokens[i + 1] === '-' && parseAddress(tokens[i]!).ok && parseAddress(tokens[i + 2]!).ok) {
      tokens.splice(i, 3, `${tokens[i]}-${tokens[i + 2]}`);
    }
  }
  return tokens.filter((t) => t !== '-');
}

function cleanLabel(tokens: string[]): string {
  const label = tokens.join(' ').replace(/^[\s:=|-]+|[\s:=|-]+$/g, '');
  return label.length > MAX_LABEL_CHARS ? `${label.slice(0, MAX_LABEL_CHARS - 1)}…` : label;
}

type NetworkToken = {
  family: Family;
  kind: ParsedEntry['kind'];
  start: bigint;
  end: bigint;
  text: string;
  hostBits?: { written: string; used: string };
};

function parseNetworkToken(token: string): Parsed<NetworkToken> {
  if (token.includes('/')) {
    const cidr = parseCidr(token);
    if (!cidr.ok) return cidr;
    const { family, start, end, prefix, input, hostBitsSet } = cidr.value;
    const text = formatCidr(family, start, prefix);
    return {
      ok: true,
      value: {
        family,
        kind: 'cidr',
        start,
        end,
        text,
        hostBits: hostBitsSet ? { written: `${formatAddress(family, input)}/${prefix}`, used: text } : undefined,
      },
    };
  }
  if (token.includes('-')) {
    const parts = token.split('-');
    if (parts.length !== 2) {
      return { ok: false, code: 'INVALID_RANGE', message: `"${token}": write a range as first-last, for example 10.0.0.5-10.0.0.20.` };
    }
    const a = parseAddress(parts[0]!);
    if (!a.ok) return a;
    const b = parseAddress(parts[1]!);
    if (!b.ok) return b;
    if (a.value.family !== b.value.family) {
      return { ok: false, code: 'MIXED_RANGE', message: `"${token}": both ends of a range must be the same IP version.` };
    }
    if (a.value.value > b.value.value) {
      return { ok: false, code: 'REVERSED_RANGE', message: `"${token}": the first address is after the last.` };
    }
    const family = a.value.family;
    return {
      ok: true,
      value: {
        family,
        kind: 'range',
        start: a.value.value,
        end: b.value.value,
        text: `${formatAddress(family, a.value.value)}-${formatAddress(family, b.value.value)}`,
      },
    };
  }
  const addr = parseAddress(token);
  if (!addr.ok) return addr;
  const { family, value } = addr.value;
  return { ok: true, value: { family, kind: 'address', start: value, end: value, text: formatAddress(family, value) } };
}

function inputTooLarge(path: string, message: string): ToolResult<never> {
  return { ok: false, diagnostics: [{ level: 'error', code: 'INPUT_TOO_LARGE', path, message }] };
}

function checkTextSize(text: string, path: string, maxChars: number, maxLines: number): ToolResult<never> | null {
  if (text.length > maxChars) {
    return inputTooLarge(path, `The input has ${text.length.toLocaleString('en-US')} characters; the limit is ${maxChars.toLocaleString('en-US')}.`);
  }
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  if (lines > maxLines) {
    return inputTooLarge(path, `The input has ${lines.toLocaleString('en-US')} lines; the limit is ${maxLines.toLocaleString('en-US')}.`);
  }
  return null;
}

/**
 * Parses a list: one network per line, as "CIDR label", "label CIDR" or "label = CIDR".
 * A network is a CIDR, a range "first-last" or a single address. "#" starts a comment.
 */
export function parseList(text: string, strictHostBits: boolean): ToolResult<ParsedEntry[]> & { entries?: Entry[] } {
  const tooLarge = checkTextSize(text, 'list', MAX_LIST_CHARS, MAX_LIST_LINES);
  if (tooLarge) return tooLarge;
  const collected: Collected = { errors: [], warnings: [] };
  const entries: Entry[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i]!;
    if (raw.length > MAX_LINE_CHARS) {
      collected.errors.push({ code: 'INVALID_LINE', message: `Line ${lineNo}: longer than ${MAX_LINE_CHARS} characters.` });
      continue;
    }
    const tokens = tokenize(stripComment(raw).trim());
    if (tokens.length === 0) continue;
    let parsed = parseNetworkToken(tokens[0]!);
    let labelTokens = tokens.slice(1);
    if (!parsed.ok && tokens.length > 1) {
      const fromEnd = parseNetworkToken(tokens[tokens.length - 1]!);
      if (fromEnd.ok) {
        parsed = fromEnd;
        labelTokens = tokens.slice(0, -1);
      } else if (!/\d/.test(tokens[0]!)) {
        parsed = fromEnd;
      }
    }
    const loosePrefix = tokens.find((t) => /^\/\d+$/.test(t));
    if (loosePrefix !== undefined) {
      collected.errors.push({
        code: 'INVALID_LINE',
        message: `Line ${lineNo}: "${loosePrefix}" is a prefix separated from its address by a space. Write the CIDR without spaces, for example 10.0.0.0/16.`,
      });
      continue;
    }
    if (!parsed.ok) {
      collected.errors.push({ code: 'INVALID_LINE', message: `Line ${lineNo}: ${parsed.message}` });
      continue;
    }
    // A second network, or a prefix split off by a space, must never become a label (issue #146):
    // "10.0.0.0/8,192.168.0.0/24" would hide a network from the overlap check, and "10.0.0.0 /16"
    // would check one address instead of the /16.
    const stray = labelTokens.find((t) => parseNetworkToken(t).ok);
    if (stray !== undefined) {
      collected.errors.push({
        code: 'INVALID_LINE',
        message: `Line ${lineNo}: "${stray}" is a second network on the same line. Put one CIDR per line; a label is text such as "prod VPC".`,
      });
      continue;
    }
    const net = parsed.value;
    if (net.hostBits) {
      const message = `Line ${lineNo}: ${net.hostBits.written} has host bits set; the network is ${net.hostBits.used}.`;
      if (strictHostBits) {
        collected.errors.push({ code: 'HOST_BITS_SET', message: `${message} Fix the address or turn off "Reject host bits".` });
        continue;
      }
      collected.warnings.push(`Line ${lineNo}: ${net.hostBits.written} has host bits set; used ${net.hostBits.used}.`);
    }
    entries.push({
      line: lineNo,
      label: cleanLabel(labelTokens),
      text: net.text,
      family: net.family,
      kind: net.kind,
      first: formatAddress(net.family, net.start),
      last: formatAddress(net.family, net.end),
      size: String(net.end - net.start + 1n),
      start: net.start,
      end: net.end,
    });
  }
  const diagnostics = lineDiagnostics(collected, 'list');
  if (collected.errors.length > 0) return { ok: false, diagnostics };
  if (entries.length === 0) {
    return {
      ok: false,
      diagnostics: [{ level: 'error', code: 'EMPTY_INPUT', path: 'list', message: 'Enter at least one CIDR, for example 10.0.0.0/16.' }],
    };
  }
  return { ok: true, output: entries.map(publicEntry), diagnostics, entries };
}

function lineNumberOf(message: string): number {
  const m = /^Line (\d+):/.exec(message);
  return m ? Number(m[1]) : 0;
}

function publicEntry(e: Entry): ParsedEntry {
  return { line: e.line, label: e.label, text: e.text, family: e.family, kind: e.kind, first: e.first, last: e.last, size: e.size };
}

function ref(e: Entry): EntryRef {
  return { line: e.line, label: e.label, text: e.text };
}

function describeRef(e: EntryRef): string {
  return e.label ? `line ${e.line} (${e.label})` : `line ${e.line}`;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ---------------------------------------------------------------------------------------------
// Overlap
// ---------------------------------------------------------------------------------------------

export function findOverlaps(input: Net03Input, options: Net03Options): ToolResult<OverlapOutput> {
  const parsed = parseList(input.list, options.strictHostBits);
  if (!parsed.ok) return parsed;
  const entries = parsed.entries!;
  const pairs: OverlapPair[] = [];
  let pairCount = 0;
  let duplicateCount = 0;
  let containmentCount = 0;
  let partialCount = 0;

  for (const family of [4, 6] as const) {
    // Sweep by start address; "active" holds entries whose range reaches the current start.
    const sorted = entries
      .filter((e) => e.family === family)
      .sort((x, y) => (x.start < y.start ? -1 : x.start > y.start ? 1 : x.end > y.end ? -1 : x.end < y.end ? 1 : x.line - y.line));
    let active: Entry[] = [];
    for (const current of sorted) {
      active = active.filter((e) => e.end >= current.start);
      for (const other of active) {
        pairCount++;
        const [a, b] = other.line < current.line ? [other, current] : [current, other];
        let relation: OverlapRelation;
        if (a.start === b.start && a.end === b.end) relation = 'duplicate';
        else if (a.start <= b.start && a.end >= b.end) relation = 'a-contains-b';
        else if (b.start <= a.start && b.end >= a.end) relation = 'b-contains-a';
        else relation = 'partial';
        if (relation === 'duplicate') duplicateCount++;
        else if (relation === 'partial') partialCount++;
        else containmentCount++;
        if (pairs.length >= MAX_PAIRS_LISTED) continue;
        const lo = a.start > b.start ? a.start : b.start;
        const hi = a.end < b.end ? a.end : b.end;
        const ra = ref(a);
        const rb = ref(b);
        const summary =
          relation === 'duplicate'
            ? `${capitalize(describeRef(ra))} and ${describeRef(rb)} are the same range.`
            : relation === 'a-contains-b'
              ? `${capitalize(describeRef(ra))} contains ${describeRef(rb)}.`
              : relation === 'b-contains-a'
                ? `${capitalize(describeRef(rb))} contains ${describeRef(ra)}.`
                : `${capitalize(describeRef(ra))} and ${describeRef(rb)} partly overlap.`;
        pairs.push({ a: ra, b: rb, relation, overlap: rangeText(family, lo, hi), overlapSize: String(hi - lo + 1n), summary });
      }
      active.push(current);
    }
  }
  pairs.sort((x, y) => x.a.line - y.a.line || x.b.line - y.b.line);

  const diagnostics = [...parsed.diagnostics];
  if (pairCount > MAX_PAIRS_LISTED) {
    diagnostics.push({
      level: 'info',
      code: 'PAIRS_TRUNCATED',
      message: `Found ${pairCount.toLocaleString('en-US')} overlapping pairs; the first ${MAX_PAIRS_LISTED.toLocaleString('en-US')} found are listed.`,
    });
  }
  return {
    ok: true,
    output: {
      mode: 'overlap',
      entries: parsed.output,
      ipv4Count: entries.filter((e) => e.family === 4).length,
      ipv6Count: entries.filter((e) => e.family === 6).length,
      pairCount,
      duplicateCount,
      containmentCount,
      partialCount,
      pairs,
      pairsTruncated: pairCount > MAX_PAIRS_LISTED,
    },
    diagnostics,
  };
}

// ---------------------------------------------------------------------------------------------
// Aggregate
// ---------------------------------------------------------------------------------------------

export function aggregate(input: Net03Input, options: Net03Options): ToolResult<AggregateOutput> {
  const parsed = parseList(input.list, options.strictHostBits);
  if (!parsed.ok) return parsed;
  const entries = parsed.entries!;
  const result: Record<Family, { cidrs: string[]; addresses: bigint }> = {
    4: { cidrs: [], addresses: 0n },
    6: { cidrs: [], addresses: 0n },
  };
  let redundantCount = 0;
  for (const family of [4, 6] as const) {
    const sorted = entries
      .filter((e) => e.family === family)
      .sort((x, y) => (x.start < y.start ? -1 : x.start > y.start ? 1 : x.end > y.end ? -1 : x.end < y.end ? 1 : 0));
    const merged: { start: bigint; end: bigint }[] = [];
    for (const e of sorted) {
      const last = merged[merged.length - 1];
      if (last && e.end <= last.end) {
        redundantCount++;
        continue;
      }
      if (last && e.start <= last.end + 1n) last.end = e.end;
      else merged.push({ start: e.start, end: e.end });
    }
    for (const m of merged) {
      result[family].cidrs.push(...rangeToCidrs(family, m.start, m.end));
      result[family].addresses += m.end - m.start + 1n;
    }
  }
  return {
    ok: true,
    output: {
      mode: 'aggregate',
      inputCount: entries.length,
      ipv4: result[4].cidrs,
      ipv6: result[6].cidrs,
      outputCount: result[4].cidrs.length + result[6].cidrs.length,
      ipv4Addresses: String(result[4].addresses),
      ipv6Addresses: String(result[6].addresses),
      redundantCount,
    },
    diagnostics: parsed.diagnostics,
  };
}

// ---------------------------------------------------------------------------------------------
// Cloud reservations (sources in spec.md)
// ---------------------------------------------------------------------------------------------

interface CloudRule {
  name: string;
  /** Reserved addresses per subnet, or null where we do not model them. */
  reservedV4: bigint;
  reservedV6: bigint | null;
  /** Allowed IPv4 subnet prefix lengths, inclusive. */
  v4Prefix: [number, number];
  /** Allowed IPv6 subnet prefix lengths. */
  v6Prefixes: readonly number[];
}

export const CLOUD_RULES: Record<Exclude<Cloud, 'none'>, CloudRule> = {
  // AWS VPC subnet sizing: first four and last address reserved in IPv4 and IPv6 subnets;
  // IPv4 /16 to /28; IPv6 /44 to /64 in steps of 4.
  aws: { name: 'AWS', reservedV4: 5n, reservedV6: 5n, v4Prefix: [16, 28], v6Prefixes: [44, 48, 52, 56, 60, 64] },
  // Azure VNet FAQ: first four and last address reserved; smallest IPv4 subnet /29, largest /2;
  // IPv6 subnets exactly /64. IPv6 reservations are not stated there, so not modeled.
  azure: { name: 'Azure', reservedV4: 5n, reservedV6: null, v4Prefix: [2, 29], v6Prefixes: [64] },
  // Google Cloud VPC subnets: first two and last two addresses of a primary IPv4 range reserved;
  // primary ranges /4 to /29 (secondary ranges reserve nothing); IPv6 subnet ranges are /64.
  gcp: { name: 'Google Cloud', reservedV4: 4n, reservedV6: null, v4Prefix: [4, 29], v6Prefixes: [64] },
};

function usableHosts(family: Family, prefix: number, cloud: Cloud): bigint {
  const size = blockSize(family, prefix);
  if (cloud === 'none') {
    if (family === 6) return size;
    if (prefix === 32) return 1n;
    if (prefix === 31) return 2n;
    return size - 2n;
  }
  const rule = CLOUD_RULES[cloud];
  const reserved = family === 4 ? rule.reservedV4 : rule.reservedV6 ?? 0n;
  return size > reserved ? size - reserved : 0n;
}

function usableRule(family: Family, cloud: Cloud): string {
  if (cloud === 'none') {
    return family === 4
      ? 'Conventional: network and broadcast excluded; /31 has 2 (RFC 3021) and /32 has 1. No cloud reservations.'
      : 'All addresses counted. IPv6 has no broadcast address.';
  }
  const rule = CLOUD_RULES[cloud];
  if (family === 4) return `${rule.name}: ${rule.reservedV4} reserved addresses per subnet deducted.`;
  return rule.reservedV6 === null
    ? `${rule.name}: all addresses counted; IPv6 reservations are not modeled.`
    : `${rule.name}: ${rule.reservedV6} reserved addresses per subnet deducted.`;
}

/** Warnings for subnet sizes the selected cloud does not allow. */
function cloudSizeWarnings(family: Family, cloud: Cloud, prefixes: Map<number, bigint>): Diagnostic[] {
  if (cloud === 'none' || prefixes.size === 0) return [];
  const rule = CLOUD_RULES[cloud];
  let bad: number[];
  let allowed: string;
  if (family === 4) {
    bad = [...prefixes.keys()].filter((p) => p < rule.v4Prefix[0] || p > rule.v4Prefix[1]);
    allowed = `/${rule.v4Prefix[0]} to /${rule.v4Prefix[1]}`;
  } else {
    bad = [...prefixes.keys()].filter((p) => !rule.v6Prefixes.includes(p));
    allowed = rule.v6Prefixes.length === 1 ? `exactly /${rule.v6Prefixes[0]}` : `/${rule.v6Prefixes.join(', /')}`;
  }
  if (bad.length === 0) return [];
  const distinct = bad.sort((a, b) => a - b).map((p) => `/${p}`);
  const n = bad.reduce((sum, p) => sum + prefixes.get(p)!, 0n);
  return [
    {
      level: 'warning',
      code: 'CLOUD_SUBNET_SIZE',
      message: `${rule.name} IPv${family} subnets must be ${allowed}. ${n.toLocaleString('en-US')} planned subnet${n === 1n ? ' is' : 's are'} ${distinct.join(', ')}.`,
    },
  ];
}

// ---------------------------------------------------------------------------------------------
// Split
// ---------------------------------------------------------------------------------------------

function parseBlock(text: string, strictHostBits: boolean): ToolResult<Cidr> {
  if (text.length > MAX_BLOCK_CHARS) return inputTooLarge('block', `The block is longer than ${MAX_BLOCK_CHARS} characters.`);
  const trimmed = text.trim().replace(/^["'`]+|["'`]+$/g, '');
  if (!trimmed) {
    return { ok: false, diagnostics: [{ level: 'error', code: 'EMPTY_INPUT', path: 'block', message: 'Enter a block to split, for example 10.20.0.0/16.' }] };
  }
  const parsed = parseCidr(trimmed);
  if (!parsed.ok) return { ok: false, diagnostics: [{ level: 'error', code: parsed.code, path: 'block', message: parsed.message }] };
  const c = parsed.value;
  const diagnostics: Diagnostic[] = [];
  if (c.hostBitsSet) {
    const written = `${formatAddress(c.family, c.input)}/${c.prefix}`;
    const used = formatCidr(c.family, c.start, c.prefix);
    if (strictHostBits) {
      return {
        ok: false,
        diagnostics: [{ level: 'error', code: 'HOST_BITS_SET', path: 'block', message: `${written} has host bits set; the network is ${used}. Fix the address or turn off "Reject host bits".` }],
      };
    }
    diagnostics.push({ level: 'warning', code: 'HOST_BITS_SET', path: 'block', message: `${written} has host bits set; used ${used}.` });
  }
  return { ok: true, output: c, diagnostics };
}

function subnetRow(
  family: Family,
  cloud: Cloud,
  index: number,
  start: bigint,
  prefix: number,
  label = '',
  requested: bigint | null = null,
): PlannedSubnet {
  const size = blockSize(family, prefix);
  return {
    index,
    label,
    cidr: formatCidr(family, start, prefix),
    first: formatAddress(family, start),
    last: formatAddress(family, start + size - 1n),
    size: String(size),
    sizeBits: FAMILY_BITS[family] - prefix,
    usable: String(usableHosts(family, prefix, cloud)),
    requested: requested === null ? null : String(requested),
  };
}

interface HostRequirement {
  line: number;
  label: string;
  hosts: bigint;
}

function parseHostRequirements(text: string): ToolResult<HostRequirement[]> {
  const tooLarge = checkTextSize(text, 'hosts', MAX_HOSTS_CHARS, MAX_HOST_LINES);
  if (tooLarge) return tooLarge;
  const errors: LineMessage[] = [];
  const reqs: HostRequirement[] = [];
  const lines = text.split(/\r?\n/);
  const isCount = (t: string) => /^\d{1,40}$/.test(t);
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const raw = lines[i]!;
    if (raw.length > MAX_LINE_CHARS) {
      errors.push({ code: 'INVALID_LINE', message: `Line ${lineNo}: longer than ${MAX_LINE_CHARS} characters.` });
      continue;
    }
    const tokens = tokenize(stripComment(raw).trim());
    if (tokens.length === 0) continue;
    let countText: string | undefined;
    let labelTokens: string[] = [];
    if (isCount(tokens[0]!)) {
      countText = tokens[0];
      labelTokens = tokens.slice(1);
    } else if (isCount(tokens[tokens.length - 1]!)) {
      countText = tokens[tokens.length - 1];
      labelTokens = tokens.slice(0, -1);
    }
    if (countText === undefined) {
      errors.push({ code: 'INVALID_LINE', message: `Line ${lineNo}: write a whole number of hosts and an optional name, for example "app 500".` });
      continue;
    }
    const hosts = BigInt(countText);
    if (hosts < 1n) {
      errors.push({ code: 'INVALID_LINE', message: `Line ${lineNo}: the host count must be at least 1.` });
      continue;
    }
    reqs.push({ line: lineNo, label: cleanLabel(labelTokens), hosts });
  }
  if (errors.length > 0) return { ok: false, diagnostics: lineDiagnostics({ errors, warnings: [] }, 'hosts') };
  if (reqs.length === 0) {
    return { ok: false, diagnostics: [{ level: 'error', code: 'EMPTY_INPUT', path: 'hosts', message: 'Enter at least one host count, for example "app 500".' }] };
  }
  return { ok: true, output: reqs, diagnostics: [] };
}

/** The longest prefix (smallest subnet) whose usable hosts reach the requirement, within cloud limits. */
function prefixForHosts(family: Family, cloud: Cloud, hosts: bigint): number | null {
  const bits = FAMILY_BITS[family];
  // IPv6 subnets are /64 or larger: SLAAC needs a 64-bit interface ID (RFC 4291 §2.5.1, RFC 7421).
  let longest = family === 6 ? 64 : bits;
  if (cloud !== 'none' && family === 4) longest = Math.min(longest, CLOUD_RULES[cloud].v4Prefix[1]);
  for (let p = longest; p >= 0; p--) {
    if (usableHosts(family, p, cloud) >= hosts) {
      if (cloud !== 'none' && family === 6) {
        // Round up to the next size the cloud allows.
        const allowed = CLOUD_RULES[cloud].v6Prefixes.filter((a) => a <= p);
        return allowed.length ? Math.max(...allowed) : p;
      }
      return p;
    }
  }
  return null;
}

export function planSplit(input: Net03Input, options: Net03Options): ToolResult<SplitOutput> {
  const block = parseBlock(input.block, options.strictHostBits);
  if (!block.ok) return block;
  const { family, start: blockStart, end: blockEnd, prefix: base } = block.output;
  const bits = FAMILY_BITS[family];
  const { cloud, splitBy } = options;
  const diagnostics: Diagnostic[] = [...block.diagnostics];
  const blockTotal = blockEnd - blockStart + 1n;
  const subnets: PlannedSubnet[] = [];
  let subnetPrefix: number | null = null;
  let subnetCount: bigint;
  let used: bigint;
  let unused: string[] = [];
  const prefixes = new Map<number, bigint>();

  const fail = (code: string, message: string, path = 'block'): ToolResult<SplitOutput> => ({
    ok: false,
    diagnostics: [...diagnostics, { level: 'error', code, path, message }],
  });

  if (splitBy === 'count' || splitBy === 'prefix') {
    let target: number;
    if (splitBy === 'count') {
      const n = options.count;
      if (!Number.isInteger(n) || n < 1 || n > MAX_SPLIT_COUNT) {
        return fail('INVALID_COUNT', `The number of subnets must be a whole number from 1 to ${MAX_SPLIT_COUNT}.`, 'count');
      }
      target = base + bitLength(BigInt(n - 1));
      if (target > bits) {
        return fail('BLOCK_TOO_SMALL', `/${base} cannot be split into ${n} subnets: that needs /${target}, longer than /${bits}.`, 'count');
      }
      subnetCount = BigInt(n);
    } else {
      target = options.prefix;
      if (!Number.isInteger(target) || target < base || target > bits) {
        return fail('INVALID_PREFIX', `The subnet prefix must be from /${base} (the block) to /${bits}.`, 'prefix');
      }
      subnetCount = 1n << BigInt(target - base);
    }
    subnetPrefix = target;
    const size = blockSize(family, target);
    const listed = subnetCount < BigInt(MAX_SUBNETS_LISTED) ? Number(subnetCount) : MAX_SUBNETS_LISTED;
    for (let i = 0; i < listed; i++) subnets.push(subnetRow(family, cloud, i + 1, blockStart + BigInt(i) * size, target));
    used = subnetCount * size;
    if (used < blockTotal) unused = rangeToCidrs(family, blockStart + used, blockEnd);
    prefixes.set(target, subnetCount);
    if (splitBy === 'count' && (subnetCount & (subnetCount - 1n)) !== 0n) {
      diagnostics.push({
        level: 'info',
        code: 'COUNT_ROUNDED',
        message: `${subnetCount} is not a power of two, so each subnet is /${target} (1/${1n << BigInt(target - base)} of the block) and the rest is left unused.`,
      });
    }
  } else {
    const reqs = parseHostRequirements(input.hosts);
    if (!reqs.ok) return { ok: false, diagnostics: [...diagnostics, ...reqs.diagnostics] };
    const sized: (HostRequirement & { prefix: number })[] = [];
    for (const r of reqs.output) {
      const p = prefixForHosts(family, cloud, r.hosts);
      if (p === null || p < base) {
        const name = r.label ? ` (${r.label})` : '';
        const blockCidr = formatCidr(family, blockStart, base);
        const blockUsable = usableHosts(family, base, cloud);
        if (p !== null && p < base && blockUsable >= r.hosts) {
          const reason =
            cloud !== 'none'
              ? `${r.hosts.toLocaleString('en-US')} hosts require at least a /${p} subnet under ${CLOUD_RULES[cloud].name} sizing rules, which is larger than ${blockCidr}.`
              : `IPv6 subnets are planned as /${p} or larger, which is larger than ${blockCidr}.`;
          return fail('REQUIREMENT_TOO_LARGE', `Line ${r.line}${name}: ${reason}`, 'hosts');
        }
        return fail(
          'REQUIREMENT_TOO_LARGE',
          `Line ${r.line}${name}: ${r.hosts.toLocaleString('en-US')} hosts do not fit in ${blockCidr}, which has ${blockUsable.toLocaleString('en-US')} usable.`,
          'hosts',
        );
      }
      sized.push({ ...r, prefix: p });
    }
    // Largest first keeps every subnet aligned: each next size divides the space already used.
    sized.sort((x, y) => x.prefix - y.prefix || x.line - y.line);
    const needed = sized.reduce((sum, r) => sum + blockSize(family, r.prefix), 0n);
    if (needed > blockTotal) {
      return fail(
        'BLOCK_TOO_SMALL',
        `The subnets need ${needed.toLocaleString('en-US')} addresses, but ${formatCidr(family, blockStart, base)} has ${blockTotal.toLocaleString('en-US')}. Use a larger block or fewer hosts.`,
        'hosts',
      );
    }
    let cursor = blockStart;
    sized.forEach((r, i) => {
      subnets.push(subnetRow(family, cloud, i + 1, cursor, r.prefix, r.label, r.hosts));
      cursor += blockSize(family, r.prefix);
    });
    subnetCount = BigInt(sized.length);
    used = needed;
    if (cursor <= blockEnd) unused = rangeToCidrs(family, cursor, blockEnd);
    for (const r of sized) prefixes.set(r.prefix, (prefixes.get(r.prefix) ?? 0n) + 1n);
    if (family === 6) {
      diagnostics.push({
        level: 'info',
        code: 'IPV6_SLASH_64',
        message: 'IPv6 subnets are planned as /64 or larger, because SLAAC and most clouds need a 64-bit interface ID.',
      });
    }
    if (cloud !== 'none' && family === 4) {
      const min = CLOUD_RULES[cloud].v4Prefix[1];
      if (sized.some((r) => r.prefix === min && usableHosts(family, min + 1, cloud) >= r.hosts)) {
        diagnostics.push({
          level: 'info',
          code: 'CLOUD_MINIMUM_SIZE',
          message: `Small requirements were rounded up to /${min}, the smallest ${CLOUD_RULES[cloud].name} subnet.`,
        });
      }
    }
  }

  diagnostics.push(...cloudSizeWarnings(family, cloud, prefixes));
  if (subnetCount > BigInt(MAX_SUBNETS_LISTED)) {
    diagnostics.push({
      level: 'info',
      code: 'SUBNETS_TRUNCATED',
      message: `${subnetCount.toLocaleString('en-US')} subnets; the first ${MAX_SUBNETS_LISTED.toLocaleString('en-US')} are listed.`,
    });
  }

  return {
    ok: true,
    output: {
      mode: 'split',
      family,
      block: formatCidr(family, blockStart, base),
      blockSize: String(blockTotal),
      splitBy,
      cloud,
      usableRule: usableRule(family, cloud),
      subnetPrefix,
      subnetCount: String(subnetCount),
      subnets,
      subnetsTruncated: subnetCount > BigInt(MAX_SUBNETS_LISTED),
      usedAddresses: String(used),
      unusedAddresses: String(blockTotal - used),
      unused,
    },
    diagnostics,
  };
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------

export function runNet03(input: Net03Input, options: Net03Options): ToolResult<Net03Output> {
  if (options.mode === 'split') return planSplit(input, options);
  if (options.mode === 'aggregate') return aggregate(input, options);
  return findOverlaps(input, options);
}

// ---------------------------------------------------------------------------------------------
// Address-space maps (#139): what the result covers, as BigInt intervals for the map strip.
// ---------------------------------------------------------------------------------------------

export const MAX_MAP_REGIONS = 256;
export const MAX_MAP_LANES = 8;
export const MAX_OVERLAP_MAPS = 6;

export interface MapRegion {
  key: string;
  kind: 'entry' | 'subnet' | 'free';
  /** The CIDR or range as text. */
  text: string;
  label: string;
  /** Inclusive start. */
  start: bigint;
  /** Exclusive end: one past the last address. */
  end: bigint;
  lane: number;
  /** The list line (entries) or the subnet number (subnets). */
  ref: number | null;
}

export interface AddressMap {
  family: Family;
  /** Inclusive start and exclusive end of the span drawn. */
  start: bigint;
  end: bigint;
  first: string;
  last: string;
  regions: MapRegion[];
  lanes: number;
  /** Regions left out to stay within MAX_MAP_REGIONS, MAX_MAP_LANES, or MAX_SUBNETS_LISTED. */
  omitted: number;
  /** Exact decimal string of omitted regions (for IPv6 splits exceeding Number.MAX_SAFE_INTEGER). */
  omittedCount: string;
  /** False when the table itself was truncated (e.g. > 1,024 subnets), so omitted blocks are not all in the table. */
  omittedInTable?: boolean;
}

/** True when a region drawn on `width` pixels would be narrower than `minPx` at true scale. */
export function belowScale(region: { start: bigint; end: bigint }, map: { start: bigint; end: bigint }, width: number, minPx: number): boolean {
  const span = map.end - map.start;
  if (span <= 0n) return false;
  // size / span * width < minPx, in integers: size * width * 1000 < span * minPx * 1000.
  return (region.end - region.start) * BigInt(Math.round(width * 1000)) < span * BigInt(Math.round(minPx * 1000));
}

/** Greedy lanes: each region takes the lowest lane whose last region ended at or before it starts. */
function assignLanes(regions: MapRegion[], maxLanes: number): { kept: MapRegion[]; lanes: number; omitted: number } {
  const ends: bigint[] = [];
  const kept: MapRegion[] = [];
  let omitted = 0;
  for (const r of regions) {
    let lane = ends.findIndex((e) => e <= r.start);
    if (lane < 0) lane = ends.length;
    if (lane >= maxLanes) {
      omitted++;
      continue;
    }
    ends[lane] = r.end;
    kept.push({ ...r, lane });
  }
  return { kept, lanes: Math.max(1, ends.length), omitted };
}

function byStart(a: { start: bigint; end: bigint }, b: { start: bigint; end: bigint }): number {
  // Larger blocks first at the same start, so a container sits above what it contains.
  if (a.start !== b.start) return a.start < b.start ? -1 : 1;
  return a.end === b.end ? 0 : a.end > b.end ? -1 : 1;
}

/** The split block, its subnets and the unused space between them, in address order. */
export function splitMap(out: SplitOutput, maxRegions = MAX_MAP_REGIONS): AddressMap | null {
  const block = parseCidr(out.block);
  if (!block.ok) return null;
  const { family, start, end } = block.value;
  const regions: MapRegion[] = [];
  for (const s of out.subnets) {
    const c = parseCidr(s.cidr);
    if (c.ok) regions.push({ key: `s${s.index}`, kind: 'subnet', text: s.cidr, label: s.label, start: c.value.start, end: c.value.end + 1n, lane: 0, ref: s.index });
  }
  out.unused.forEach((u, i) => {
    const c = parseCidr(u);
    if (c.ok) regions.push({ key: `f${i}`, kind: 'free', text: u, label: 'Unused', start: c.value.start, end: c.value.end + 1n, lane: 0, ref: null });
  });
  regions.sort(byStart);
  const kept = regions.slice(0, maxRegions);
  const unlisted = BigInt(out.subnetCount) - BigInt(out.subnets.length);
  const totalOmitted = BigInt(regions.length - kept.length) + (unlisted > 0n ? unlisted : 0n);
  return {
    family,
    start,
    end: end + 1n,
    first: formatAddress(family, start),
    last: formatAddress(family, end),
    regions: kept,
    lanes: 1,
    omitted: totalOmitted > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(totalOmitted),
    omittedCount: String(totalOmitted),
    omittedInTable: !out.subnetsTruncated,
  };
}

/**
 * One map per cluster of overlapping entries (entries that only touch are not a cluster), so a
 * /28 inside a /16 is drawn against the /16, not against all of IPv4. Clusters come in address
 * order, IPv4 first; each gets lanes so nested and partial overlaps sit on separate rows.
 */
export function overlapMaps(
  out: OverlapOutput,
  opts: { maxMaps?: number; maxLanes?: number } = {},
): { maps: AddressMap[]; omittedMaps: number } {
  const maxMaps = opts.maxMaps ?? MAX_OVERLAP_MAPS;
  const maxLanes = opts.maxLanes ?? MAX_MAP_LANES;
  const clusters: { family: Family; regions: MapRegion[] }[] = [];
  for (const family of [4, 6] as const) {
    const regions: MapRegion[] = [];
    for (const e of out.entries) {
      if (e.family !== family) continue;
      const first = parseAddress(e.first);
      const last = parseAddress(e.last);
      if (!first.ok || !last.ok) continue;
      regions.push({ key: `l${e.line}`, kind: 'entry', text: e.text, label: e.label, start: first.value.value, end: last.value.value + 1n, lane: 0, ref: e.line });
    }
    regions.sort(byStart);
    // Sweep in address order; a region starting at or past the cluster's reach starts a new one.
    let current: MapRegion[] = [];
    let reach = 0n;
    for (const r of regions) {
      if (current.length && r.start >= reach) {
        if (current.length > 1) clusters.push({ family, regions: current });
        current = [];
      }
      if (!current.length || r.end > reach) reach = r.end;
      current.push(r);
    }
    if (current.length > 1) clusters.push({ family, regions: current });
  }
  const maps = clusters.slice(0, maxMaps).map(({ family, regions }): AddressMap => {
    const start = regions[0]!.start;
    const end = regions.reduce((m, r) => (r.end > m ? r.end : m), start);
    const laid = assignLanes(regions, maxLanes);
    return {
      family,
      start,
      end,
      first: formatAddress(family, start),
      last: formatAddress(family, end - 1n),
      regions: laid.kept,
      lanes: laid.lanes,
      omitted: laid.omitted,
      omittedCount: String(laid.omitted),
      omittedInTable: true,
    };
  });
  return { maps, omittedMaps: clusters.length - maps.length };
}

/**
 * Only the input fields shown for the active task and split mode, so values left in hidden tabs
 * are never serialized into an opted-in share link.
 */
export function visibleShareInput(input: Net03Input, options: Pick<Net03Options, 'mode' | 'splitBy'>): Net03Input {
  if (options.mode !== 'split') return { list: input.list, block: '', hosts: '' };
  return { list: '', block: input.block, hosts: options.splitBy === 'hosts' ? input.hosts : '' };
}
