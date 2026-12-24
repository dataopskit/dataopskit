// SWE-04 Hash and UUID workbench (#67). Pure logic: no DOM, no globals. The digest function, the
// random source and the clock are passed in, so tests are deterministic; tool.ts wires in Web Crypto.
//
// Sources:
// - SHA-1, SHA-256, SHA-384, SHA-512: FIPS 180-4, https://csrc.nist.gov/pubs/fips/180-4/upd1/final
// - UUID layouts, versions, variants and batch monotonicity: RFC 9562, https://www.rfc-editor.org/rfc/rfc9562
// - ULID: https://github.com/ulid/spec

import type { Diagnostic, ToolResult } from '@dataopskit/core';

export type Mode = 'hash' | 'generate' | 'inspect';
export type Algorithm = 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512';
export type IdKind = 'uuid-v4' | 'uuid-v7' | 'ulid';
export type LetterCase = 'standard' | 'lower' | 'upper';

export const ALGORITHMS: readonly Algorithm[] = ['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512'];
/** Digest length in bytes (FIPS 180-4 §1, Figure 1). */
export const DIGEST_BYTES: Readonly<Record<Algorithm, number>> = {
  'SHA-1': 20,
  'SHA-256': 32,
  'SHA-384': 48,
  'SHA-512': 64,
};

const MiB = 1024 * 1024;
/** Pasted text, as UTF-8 bytes. */
export const MAX_TEXT_BYTES = 4 * MiB;
/** A local file is read whole into memory before hashing. */
export const MAX_FILE_BYTES = 256 * MiB;
export const MAX_COUNT = 1000;
/** Longest Inspect input, so a pasted file never reaches the parser. */
export const MAX_ID_CHARS = 200;

export interface WorkbenchInput {
  /** Text to hash (Hash mode). */
  text: string;
  /** An expected hash to compare against (Hash mode). Optional. */
  expected: string;
  /** A UUID or ULID (Inspect mode). */
  id: string;
}

export interface WorkbenchOptions {
  mode: Mode;
  kind: IdKind;
  count: number;
  letterCase: LetterCase;
  hyphens: boolean;
}

export interface Digest {
  algorithm: Algorithm;
  hex: string;
  base64: string;
}

export type Comparison =
  | { status: 'none' }
  | { status: 'match'; algorithm: Algorithm; format: 'hex' | 'base64'; note?: string }
  | {
      status: 'mismatch';
      algorithm: Algorithm;
      format: 'hex' | 'base64';
      expected: string;
      actual: string;
      /** First differing character, counted from 1. */
      firstDifference: number;
      note?: string;
    }
  | { status: 'unknown-length'; message: string }
  | { status: 'unreadable'; message: string };

export interface HashOutput {
  source: 'text' | 'file';
  bytes: number;
  digests: Digest[];
  comparison: Comparison;
  /** The text ends in a line break, which is hashed too. */
  endsWithNewline: boolean;
}

export interface GenerateOutput {
  kind: IdKind;
  ids: string[];
  /** One ID per line, for Copy all. */
  text: string;
}

export interface InspectField {
  key: string;
  label: string;
  value: string;
}

export interface InspectOutput {
  format: 'uuid' | 'ulid';
  /** "UUID version 7", "ULID", "Nil UUID". */
  title: string;
  canonical: string;
  version: number | null;
  /** ISO 8601 UTC, when the ID carries a time. */
  timestamp: string | null;
  fields: InspectField[];
  notes: string[];
}

export type WorkbenchOutput =
  | { mode: 'hash'; hash: HashOutput }
  | { mode: 'generate'; generate: GenerateOutput }
  | { mode: 'inspect'; inspect: InspectOutput };

export type DigestFn = (algorithm: Algorithm, data: Uint8Array) => Promise<ArrayBuffer | Uint8Array>;

export interface Deps {
  digest: DigestFn;
  /** n cryptographically random bytes. */
  randomBytes: (n: number) => Uint8Array;
  /** A random (version 4) UUID, as crypto.randomUUID gives it. */
  randomUUID: () => string;
  /** Unix time in milliseconds. */
  now: () => number;
}

function fail<T>(code: string, message: string): ToolResult<T> {
  return { ok: false, diagnostics: [{ level: 'error', code, message }] };
}

// ---------------------------------------------------------------------------------------------
// Encoding helpers

const HEX = '0123456789abcdef';

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) out += HEX[b >> 4]! + HEX[b & 15]!;
  return out;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Standard, padded Base64 (RFC 4648 §4). */
export function toBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!,
      b = bytes[i + 1],
      c = bytes[i + 2];
    const n = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!;
    out += b === undefined ? '=' : B64[(n >> 6) & 63]!;
    out += c === undefined ? '=' : B64[n & 63]!;
  }
  return out;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// ---------------------------------------------------------------------------------------------
// Hash

/** Hashes bytes with all four algorithms and compares them with `expected` (which may be empty). */
export async function hashBytes(
  bytes: Uint8Array,
  expected: string,
  digest: DigestFn,
  source: 'text' | 'file' = 'file',
): Promise<ToolResult<HashOutput>> {
  if (source === 'file' && bytes.length > MAX_FILE_BYTES) {
    return fail('FILE_TOO_LARGE', `The file is ${bytes.length} bytes; this tool hashes files up to ${MAX_FILE_BYTES / MiB} MiB.`);
  }
  const digests: Digest[] = [];
  for (const algorithm of ALGORITHMS) {
    const raw = new Uint8Array(await digest(algorithm, bytes));
    digests.push({ algorithm, hex: toHex(raw), base64: toBase64(raw) });
  }
  return {
    ok: true,
    output: {
      source,
      bytes: bytes.length,
      digests,
      comparison: compareHash(expected, digests),
      endsWithNewline: bytes.length > 0 && bytes[bytes.length - 1] === 0x0a,
    },
    diagnostics: [],
  };
}

/** Encodes text as UTF-8 and hashes it. Unpaired surrogates are refused, not replaced. */
export async function hashText(text: string, expected: string, digest: DigestFn): Promise<ToolResult<HashOutput>> {
  const lone = LONE_SURROGATE.exec(text);
  if (lone) {
    return fail(
      'UNPAIRED_SURROGATE',
      `Character ${lone.index + 1} is half of a UTF-16 surrogate pair, which has no UTF-8 form. Encoders would replace it with U+FFFD and hash that instead, so this tool stops.`,
    );
  }
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_TEXT_BYTES) {
    return fail('TEXT_TOO_LARGE', `The text is ${bytes.length} UTF-8 bytes; pasted text is limited to ${MAX_TEXT_BYTES / MiB} MiB. Hash it as a file instead.`);
  }
  return hashBytes(bytes, expected, digest, 'text');
}

/**
 * The same hashes, compared with another expected hash (#154). It reads only the digests already
 * computed, so editing the expected hash after a run never hashes the text or file again, and the
 * comparison always belongs to the expected hash given here, never to the one the run started with.
 */
export function withExpected(out: HashOutput, expected: string): HashOutput {
  return { ...out, comparison: compareHash(expected, out.digests) };
}

const HEX_LENGTH: Readonly<Record<number, Algorithm>> = { 40: 'SHA-1', 64: 'SHA-256', 96: 'SHA-384', 128: 'SHA-512' };
const BASE64_LENGTH: Readonly<Record<number, Algorithm>> = { 27: 'SHA-1', 43: 'SHA-256', 64: 'SHA-384', 86: 'SHA-512' };
/** The algorithm a hash is labelled with, as in "sha256:" (Docker) and "sha256-" (Subresource Integrity). */
const LABEL = /^sha-?(1|256|384|512)[:=-]/i;

/**
 * Why a labelled hash can't be compared: its length belongs to no algorithm or to another one. Going
 * by the length alone would call a SHA-1 hash labelled "sha256:" a match.
 */
function wrongLength(label: Algorithm, length: number, lengths: Readonly<Record<number, Algorithm>>, unit: string): Comparison {
  const expected = Object.keys(lengths).find((key) => lengths[Number(key)] === label)!;
  const other = lengths[length];
  return {
    status: 'unknown-length',
    message: `The label says ${label}, which has ${expected} ${unit}, but this hash has ${length}${other ? `, the length of ${other}` : ''}. Nothing was compared. Check the label and the hash.`,
  };
}

function firstDiff(a: string, b: string): number {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i + 1;
}

/**
 * Compares an expected hash with the computed digests. Hex ignores case and whitespace
 * (FIPS 180-4's examples group hex in words of 8). The length picks the algorithm; a "sha256:" or
 * "sha256-" label (Docker, Subresource Integrity) must agree with it. `sha256sum` output ("<hash>  <file>") is read by its first word.
 * Otherwise the text is tried as Base64 or Base64URL, with or without padding.
 */
export function compareHash(expected: string, digests: readonly Digest[]): Comparison {
  let text = expected.trim();
  if (!text) return { status: 'none' };
  let note: string | undefined;
  const labelled = LABEL.exec(text);
  const label = labelled ? (`SHA-${labelled[1]}` as Algorithm) : undefined;
  if (labelled) text = text.slice(labelled[0].length);
  let hex = text.replace(/\s+/g, '').toLowerCase();
  if (!/^[0-9a-f]+$/.test(hex)) {
    const first = text.split(/\s+/)[0]!.toLowerCase();
    if (/^[0-9a-f]+$/.test(first) && HEX_LENGTH[first.length]) {
      hex = first;
      note = 'Compared the first word only; the rest looks like a file name.';
    }
  }
  if (/^[0-9a-f]+$/.test(hex)) {
    const algorithm = HEX_LENGTH[hex.length];
    if (label && algorithm !== label) return wrongLength(label, hex.length, HEX_LENGTH, 'hex digits');
    if (!algorithm) {
      const message =
        hex.length === 32
          ? '32 hex digits is the length of an MD5 hash. Web Crypto has no MD5, so this tool can’t compute one to compare.'
          : `${hex.length} hex digits isn’t the length of a SHA-1 (40), SHA-256 (64), SHA-384 (96) or SHA-512 (128) hash.`;
      return { status: 'unknown-length', message };
    }
    const actual = digests.find((d) => d.algorithm === algorithm)!.hex;
    return actual === hex
      ? { status: 'match', algorithm, format: 'hex', note }
      : { status: 'mismatch', algorithm, format: 'hex', expected: hex, actual, firstDifference: firstDiff(hex, actual), note };
  }
  const b64 = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (/^[A-Za-z0-9+/]+$/.test(b64)) {
    if (label && BASE64_LENGTH[b64.length] !== label) return wrongLength(label, b64.length, BASE64_LENGTH, 'Base64 characters without padding');
    for (const d of digests) {
      const actual = d.base64.replace(/=+$/, '');
      if (actual.length !== b64.length) continue;
      return actual === b64
        ? { status: 'match', algorithm: d.algorithm, format: 'base64' }
        : { status: 'mismatch', algorithm: d.algorithm, format: 'base64', expected: b64, actual, firstDifference: firstDiff(b64, actual) };
    }
    return {
      status: 'unknown-length',
      message: `${b64.length} Base64 characters isn’t the length of a SHA-1 (27), SHA-256 (43), SHA-384 (64) or SHA-512 (86) hash, without padding.`,
    };
  }
  return { status: 'unreadable', message: 'The expected hash isn’t hex or Base64. Paste just the hash.' };
}

// ---------------------------------------------------------------------------------------------
// Generate

/** Formats 32 hex digits as a UUID. */
export function formatUuid(hex32: string, letterCase: LetterCase, hyphens: boolean): string {
  const h = letterCase === 'upper' ? hex32.toUpperCase() : hex32.toLowerCase();
  return hyphens ? `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}` : h;
}

function bigFromBytes(bytes: Uint8Array): bigint {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  return n;
}

const MAX_MS = (1n << 48n) - 1n;
const RAND74 = (1n << 74n) - 1n;
const RAND80 = (1n << 80n) - 1n;

/**
 * A UUID version 7 (RFC 9562 §5.7): unix_ts_ms (48 bits), ver = 0111, rand_a (12 bits),
 * var = 10, rand_b (62 bits). `rand74` fills rand_a then rand_b.
 */
export function uuidV7Hex(ms: bigint, rand74: bigint): string {
  const v = (ms << 80n) | (0x7n << 76n) | ((rand74 >> 62n) << 64n) | (0x2n << 62n) | (rand74 & ((1n << 62n) - 1n));
  return v.toString(16).padStart(32, '0');
}

export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A ULID: 48-bit Unix ms time then 80 random bits, as 26 Crockford base32 characters. */
export function encodeUlid(ms: bigint, rand80: bigint): string {
  let v = (ms << 80n) | rand80;
  let out = '';
  for (let i = 0; i < 26; i++) {
    out = CROCKFORD[Number(v & 31n)]! + out;
    v >>= 5n;
  }
  return out;
}

/**
 * Makes `count` IDs. Within one batch, a v7 UUID or ULID made in the same millisecond as the one
 * before it takes that one's random value plus one (RFC 9562 §6.2 Method 2; the ULID spec's
 * monotonicity), and the clock never runs backwards, so the batch sorts in the order it was made.
 */
export function generateIds(options: Pick<WorkbenchOptions, 'kind' | 'count' | 'letterCase' | 'hyphens'>, deps: Omit<Deps, 'digest'>): ToolResult<GenerateOutput> {
  const { kind, count, letterCase, hyphens } = options;
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
    return fail('COUNT_OUT_OF_RANGE', `Choose a whole number of IDs from 1 to ${MAX_COUNT.toLocaleString('en-US')}.`);
  }
  const ids: string[] = [];
  let lastMs = -1n;
  let rand = 0n;
  for (let i = 0; i < count; i++) {
    if (kind === 'uuid-v4') {
      ids.push(formatUuid(deps.randomUUID().replace(/-/g, ''), letterCase, hyphens));
      continue;
    }
    const nowMs = BigInt(Math.floor(deps.now()));
    if (nowMs < 0n || nowMs > MAX_MS) return fail('CLOCK_OUT_OF_RANGE', 'The clock is outside the 48-bit millisecond range these IDs can hold.');
    const limit = kind === 'ulid' ? RAND80 : RAND74;
    if (nowMs <= lastMs) {
      rand += 1n;
      if (rand > limit) {
        return fail('RANDOM_OVERFLOW', 'The random part ran out of room within one millisecond. Generate the batch again.');
      }
    } else {
      lastMs = nowMs;
      rand = bigFromBytes(deps.randomBytes(10)) & limit;
    }
    ids.push(kind === 'ulid' ? (letterCase === 'lower' ? encodeUlid(lastMs, rand).toLowerCase() : encodeUlid(lastMs, rand)) : formatUuid(uuidV7Hex(lastMs, rand), letterCase, hyphens));
  }
  return { ok: true, output: { kind, ids, text: ids.join('\n') }, diagnostics: [] };
}

// ---------------------------------------------------------------------------------------------
// Inspect

/** 100-ns intervals between 1582-10-15T00:00:00Z (the Gregorian reform) and the Unix epoch (RFC 9562 §5.1). */
const GREGORIAN_OFFSET = 0x01b21dd213814000n;

/** ISO 8601 UTC with seven fractional digits, from a count of 100-ns intervals since 1582-10-15. */
export function isoFromGregorianTicks(ticks: bigint): { iso: string; unixMs: bigint } {
  const unix100ns = ticks - GREGORIAN_OFFSET;
  let ms = unix100ns / 10000n;
  let rest = unix100ns % 10000n;
  if (rest < 0n) {
    ms -= 1n;
    rest += 10000n;
  }
  const iso = new Date(Number(ms)).toISOString();
  return { iso: `${iso.slice(0, -1)}${rest.toString().padStart(4, '0')}Z`, unixMs: ms };
}

const VERSION_NAMES: Readonly<Record<number, string>> = {
  0: 'Unused',
  1: 'Gregorian time-based',
  2: 'DCE Security',
  3: 'Name-based (MD5)',
  4: 'Random',
  5: 'Name-based (SHA-1)',
  6: 'Reordered Gregorian time-based',
  7: 'Unix Epoch time-based',
  8: 'Custom (vendor-specific)',
};

const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

function futureNote(ms: bigint, now: number): string[] {
  return Number(ms) > now + FUTURE_SLACK_MS
    ? ['The timestamp is more than a day in the future. The clock that made it was wrong, or the ID isn’t really time-based.']
    : [];
}

function unixField(ms: bigint): InspectField {
  return { key: 'unixMs', label: 'Unix time (ms)', value: ms.toString() };
}

export function inspectUuid(hex: string, now: number, notes: string[]): InspectOutput {
  const canonical = formatUuid(hex, 'lower', true);
  const n = BigInt('0x' + hex);
  const fields: InspectField[] = [{ key: 'canonical', label: 'Canonical form', value: canonical }];
  if (n === 0n || n === (1n << 128n) - 1n) {
    const nil = n === 0n;
    return {
      format: 'uuid',
      title: nil ? 'Nil UUID' : 'Max UUID',
      canonical,
      version: null,
      timestamp: null,
      fields,
      notes: [...notes, nil ? 'All 128 bits are zero (RFC 9562 §5.9). It often stands for “no value”.' : 'All 128 bits are one (RFC 9562 §5.10). It often stands for “the largest value”.'],
    };
  }
  const octet8 = parseInt(hex.slice(16, 18), 16);
  let variant: string;
  if (octet8 >> 7 === 0) variant = '0xxx: reserved, NCS backward compatibility';
  else if (octet8 >> 6 === 0b10) variant = '10xx: RFC 9562 (OSF DCE)';
  else if (octet8 >> 5 === 0b110) variant = '110x: reserved, Microsoft backward compatibility';
  else variant = '111x: reserved for future definition';
  const rfc = octet8 >> 6 === 0b10;
  const versionNibble = parseInt(hex[12]!, 16);
  let timestamp: string | null = null;
  let version: number | null = null;
  if (rfc) {
    version = versionNibble;
    fields.push({ key: 'version', label: 'Version', value: `${versionNibble}: ${VERSION_NAMES[versionNibble] ?? 'Reserved for future definition'}` });
  } else {
    notes.push('The version field only has a meaning for the RFC 9562 variant, so it isn’t read here.');
  }
  fields.push({ key: 'variant', label: 'Variant', value: variant });
  const clockSeq = () => BigInt('0x' + hex.slice(16, 20)) & 0x3fffn;
  const node = () => hex.slice(20).match(/../g)!.join(':');
  if (version === 1 || version === 6) {
    const ticks =
      version === 1
        ? (BigInt('0x' + hex.slice(13, 16)) << 48n) | (BigInt('0x' + hex.slice(8, 12)) << 32n) | BigInt('0x' + hex.slice(0, 8))
        : (BigInt('0x' + hex.slice(0, 12)) << 12n) | BigInt('0x' + hex.slice(13, 16));
    const t = isoFromGregorianTicks(ticks);
    timestamp = t.iso;
    fields.push({ key: 'timestamp', label: 'Timestamp (UTC)', value: t.iso });
    fields.push(unixField(t.unixMs));
    fields.push({ key: 'ticks', label: '100-ns ticks since 1582-10-15', value: ticks.toString() });
    fields.push({ key: 'clockSeq', label: 'Clock sequence', value: clockSeq().toString() });
    const multicast = (parseInt(hex.slice(20, 22), 16) & 1) === 1;
    fields.push({ key: 'node', label: 'Node', value: node() });
    notes.push(
      multicast
        ? 'The node’s multicast bit is set, so it’s a random node ID, not a network card address (RFC 9562 §6.10).'
        : 'The node may be the network card (MAC) address of the machine that made this UUID (RFC 9562 §5.1).',
    );
    notes.push(...futureNote(t.unixMs, now));
  } else if (version === 7) {
    const ms = BigInt('0x' + hex.slice(0, 12));
    timestamp = new Date(Number(ms)).toISOString();
    fields.push({ key: 'timestamp', label: 'Timestamp (UTC)', value: timestamp });
    fields.push(unixField(ms));
    notes.push(...futureNote(ms, now));
  } else if (version === 2) {
    notes.push('Version 2 replaces part of the time with a local domain ID, so no timestamp is decoded (RFC 9562 §5.2).');
  } else if (version === 4) {
    notes.push('Version 4 is 122 random bits; it carries no time.');
  } else if (version === 3 || version === 5) {
    notes.push('A name-based UUID is a hash of a namespace and a name; it carries no time and can’t be reversed.');
  } else if (version === 8) {
    notes.push('Version 8 layouts are defined by whoever made the UUID (RFC 9562 §5.8), so nothing more is decoded.');
  } else if (version !== null) {
    notes.push(`Version ${version} isn’t defined by RFC 9562.`);
  }
  return {
    format: 'uuid',
    title: version !== null ? `UUID version ${version}` : 'UUID (non-RFC variant)',
    canonical,
    version,
    timestamp,
    fields,
    notes,
  };
}

/** Decodes a ULID, which must already be 26 characters. */
export function inspectUlid(text: string, now: number, notes: string[]): ToolResult<InspectOutput> {
  const upper = text.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    const c = upper[i]!;
    if (!CROCKFORD.includes(c)) {
      const hint = 'ILO'.includes(c)
        ? ` Some Crockford decoders read ${c === 'O' ? 'O as 0' : `${c} as 1`}; the ULID spec doesn’t, so this tool doesn’t guess.`
        : '';
      return fail('ULID_BAD_CHARACTER', `Character ${i + 1}, “${text[i]}”, isn’t in Crockford’s base32 (0–9 and A–Z without I, L, O and U).${hint}`);
    }
  }
  if (upper[0]! > '7') {
    return fail('ULID_OVERFLOW', `A ULID’s time is 48 bits, so its first character is 0–7; “${text[0]}” would overflow. The largest valid ULID is 7ZZZZZZZZZZZZZZZZZZZZZZZZZ.`);
  }
  let v = 0n;
  for (const c of upper) v = (v << 5n) | BigInt(CROCKFORD.indexOf(c));
  const ms = v >> 80n;
  const iso = new Date(Number(ms)).toISOString();
  if (text !== upper) notes.push('Lowercase input: ULIDs are case-insensitive, and the canonical form is uppercase.');
  notes.push(...futureNote(ms, now));
  return {
    ok: true,
    output: {
      format: 'ulid',
      title: 'ULID',
      canonical: upper,
      version: null,
      timestamp: iso,
      fields: [
        { key: 'canonical', label: 'Canonical form', value: upper },
        { key: 'timestamp', label: 'Timestamp (UTC)', value: iso },
        unixField(ms),
        { key: 'randomness', label: 'Randomness (80 bits)', value: upper.slice(10) },
      ],
      notes,
    },
    diagnostics: [],
  };
}

/** Reads a UUID (canonical, 32 hex digits, braces or urn:uuid:) or a ULID and decodes it. */
export function inspectId(raw: string, now: number): ToolResult<InspectOutput> {
  let text = raw.trim();
  if (!text) return fail('EMPTY_INPUT', 'Paste a UUID or a ULID to inspect.');
  if (text.length > MAX_ID_CHARS) return fail('INPUT_TOO_LONG', `Paste one ID; this is ${text.length} characters.`);
  const notes: string[] = [];
  if (/^urn:uuid:/i.test(text)) {
    text = text.slice(9);
    notes.push('Read past the urn:uuid: prefix (RFC 9562 §4).');
  } else if (text.startsWith('{') && text.endsWith('}')) {
    text = text.slice(1, -1);
    notes.push('Read inside the braces, the Microsoft GUID style.');
  }
  if (text.length === 26 && !text.includes('-')) return inspectUlid(text, now, notes);
  const compact = text.replace(/-/g, '');
  if (compact.length !== 32) {
    return fail(
      'UNKNOWN_FORMAT',
      `${text.length} characters isn’t a UUID or a ULID. A UUID is 32 hex digits (36 characters with hyphens); a ULID is 26 characters.`,
    );
  }
  const bad = /[^0-9a-fA-F-]/.exec(text);
  if (bad) return fail('UUID_BAD_CHARACTER', `Character ${bad.index + 1}, “${bad[0]}”, isn’t a hex digit (0–9, a–f).`);
  if (text.includes('-')) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) {
      return fail('UUID_BAD_HYPHENS', 'Hyphens must split the 32 hex digits into groups of 8, 4, 4, 4 and 12.');
    }
  } else {
    notes.push('No hyphens: the canonical form groups the digits 8-4-4-4-12.');
  }
  if (/[A-F]/.test(text)) notes.push('Uppercase input: UUIDs are case-insensitive, and RFC 9562 output is lowercase.');
  return { ok: true, output: inspectUuid(compact.toLowerCase(), now, notes), diagnostics: [] };
}

// ---------------------------------------------------------------------------------------------
// One entry point for tool.run

export async function runWorkbench(input: WorkbenchInput, options: WorkbenchOptions, deps: Deps): Promise<ToolResult<WorkbenchOutput>> {
  const wrap = <T, O>(r: ToolResult<T>, f: (o: T) => O): ToolResult<O> =>
    r.ok ? { ok: true, output: f(r.output), diagnostics: r.diagnostics } : { ok: false, diagnostics: r.diagnostics as Diagnostic[] };
  if (options.mode === 'hash') return wrap(await hashText(input.text, input.expected, deps.digest), (hash) => ({ mode: 'hash' as const, hash }));
  if (options.mode === 'generate') return wrap(generateIds(options, deps), (generate) => ({ mode: 'generate' as const, generate }));
  return wrap(inspectId(input.id, deps.now()), (inspect) => ({ mode: 'inspect' as const, inspect }));
}
