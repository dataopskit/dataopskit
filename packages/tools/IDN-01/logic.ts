import type { Diagnostic, ToolResult } from '@dataopskit/core';
import { formatJson, MAX_DEPTH, repeatedKeys } from '@dataopskit/tool-dat-02/logic';

export const IDN01_MAX_INPUT_BYTES = 128 * 1024;
/** How deeply the header or the claims may nest, counting the object itself: JSON Formatter's limit. */
export const IDN01_MAX_DEPTH = MAX_DEPTH;

export interface JwtInput {
  token: string;
}

export interface JwtOptions {
  /**
   * Optional injected Unix timestamp in seconds for deterministic expiry/nbf evaluation.
   * Defaults to Date.now() / 1000 when omitted.
   */
  nowEpochSeconds?: number;
}

export interface JwtOutput {
  warning: string;
  signatureVerified: false;
  signaturePresent: boolean;
  /** As JavaScript reads it, for the checks. Long numbers are rounded, so show `headerJson` instead. */
  header: Record<string, unknown>;
  /** As JavaScript reads it, for the checks. Long numbers are rounded, so show `claimsJson` instead. */
  claims: Record<string, unknown>;
  /** The header to show and copy: every number as the token writes it, hidden characters escaped. */
  headerJson: string;
  /** The claims to show and copy: every number as the token writes it, hidden characters escaped. */
  claimsJson: string;
  expiry: string;
  notBefore: string;
  issuedAt: string;
  expiryObservation: string;
  notBeforeObservation: string;
}

/**
 * `Authorization: Bearer <token>` or `Bearer <token>`, as copied from curl, browser DevTools or an
 * HTTP log (#172). Case-insensitive; the header name is optional.
 */
const AUTH_PREFIX_REGEX = /^(?:authorization\s*:\s*)?bearer(?:\s+|$)/i;

/**
 * The token with surrounding whitespace and any leading `Authorization:` / `Bearer ` removed, and
 * whether a prefix was removed. Nothing else in the text changes.
 */
export function stripAuthorizationPrefix(raw: string): { token: string; prefixRemoved: boolean } {
  const trimmed = raw.trim();
  const match = AUTH_PREFIX_REGEX.exec(trimmed);
  return match ? { token: trimmed.slice(match[0].length).trim(), prefixRemoved: true } : { token: trimmed, prefixRemoved: false };
}

const BASE64URL_SEGMENT_REGEX = /^[A-Za-z0-9_-]+$/;
const BASE64URL_SIGNATURE_REGEX = /^[A-Za-z0-9_-]*$/;

/**
 * Hidden Unicode direction-control (BiDi overrides/isolates/marks) and zero-width / invisible
 * formatting characters that can make a claim value visually spoof another string.
 */
const HIDDEN_UNICODE_RE = /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g;

function escapeHiddenUnicode(text: string): string {
  return text.replace(
    HIDDEN_UNICODE_RE,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`,
  );
}

/**
 * Indents a decoded segment for display from its own text, so every number keeps its digits: a
 * JavaScript number would turn 9007199254740993 into 9007199254740992 and 1e400 into null. Hidden
 * BiDi and zero-width characters become valid JSON `\uXXXX` escapes, so visually spoofed claims are
 * unmistakable. It also refuses nesting that the checks below, which call themselves, can't take.
 */
function formatSegment(text: string): { ok: true; json: string } | { ok: false; code: string; message: string } {
  const res = formatJson({ text }, { mode: 'pretty', indent: '2', sortKeys: false });
  if (res.ok) return { ok: true, json: escapeHiddenUnicode(res.output.formatted) };
  const { code, message } = res.diagnostics[0]!;
  return {
    ok: false,
    code,
    message: code === 'NESTING_LIMIT' ? `Its JSON is nested more than ${IDN01_MAX_DEPTH} levels deep, which is more than this tool reads.` : message,
  };
}

/** How many repeated names one warning lists; it counts them all. */
const NAMED_REPEATS = 5;
/** A longer path loses its middle, so its start and the repeated name at its end stay readable. */
const MAX_PATH_CHARS = 60;

/** `claims.x[2].sub`, or `claims["https://…"]` for a name that isn't a plain word. */
function pathText(part: 'header' | 'claims', path: (string | number)[]): string {
  const steps = path.map((step) =>
    typeof step === 'number' ? `[${step}]` : /^[A-Za-z_$][\w$-]*$/.test(step) ? `.${step}` : `[${escapeHiddenUnicode(JSON.stringify(step))}]`,
  );
  const chars = [...(part + steps.join(''))];
  return chars.length > MAX_PATH_CHARS ? `${chars.slice(0, 35).join('')}…${chars.slice(-24).join('')}` : chars.join('');
}

/**
 * RFC 7519 §4 and RFC 7515 §4 say names must be unique, and let a reader reject a repeat or keep the
 * last one. Programs differ, so the warning doesn't say which value a verifier would use.
 */
function repeatedNames(part: 'header' | 'claims', text: string): Diagnostic[] {
  const { count, first } = repeatedKeys(text, NAMED_REPEATS);
  if (!count) return [];
  const paths = first.map((path) => pathText(part, path));
  const more = count > paths.length ? ` and ${(count - paths.length).toLocaleString('en-US')} more` : '';
  return [
    {
      level: 'warning',
      code: 'REPEATED_NAME',
      path: paths[0],
      message: `The ${part} ${part === 'claims' ? 'use' : 'uses'} the same name more than once in one object: ${paths.join(', ')}${more}. Only the last value is shown here. Another program may read a different one or reject the token.`,
    },
  ];
}

const segmentError = (part: 'Header' | 'Payload', { code, message }: { code: string; message: string }): ToolResult<JwtOutput> => ({
  ok: false,
  diagnostics: [{ level: 'error', code, path: 'token', message: `${part} error: ${message}` }],
});

/** The whole decoded result as one JSON document to copy, with the header and claims as shown. */
export function decodedJson(output: JwtOutput): string {
  const { headerJson, claimsJson, ...rest } = output;
  const shown: Record<string, string> = { header: headerJson, claims: claimsJson };
  // A line break in JSON text is always layout (inside a string it is written \n), so it can be indented.
  const fields = Object.entries(rest).map(([key, value]) => `  ${JSON.stringify(key)}: ${(shown[key] ?? JSON.stringify(value)).replaceAll('\n', '\n  ')}`);
  return `{\n${fields.join(',\n')}\n}`;
}

function collectHiddenUnicodeFields(
  value: unknown,
  path: string,
  fields: Set<string>,
  codePoints: Set<string>,
): void {
  const scanString = (s: string, fieldPath: string) => {
    HIDDEN_UNICODE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = HIDDEN_UNICODE_RE.exec(s)) !== null) {
      fields.add(fieldPath);
      codePoints.add(`U+${m[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
    }
  };
  if (typeof value === 'string') {
    scanString(value, path);
  } else if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectHiddenUnicodeFields(value[i], `${path}[${i}]`, fields, codePoints);
    }
  } else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      const safeKey = escapeHiddenUnicode(k);
      const childPath = `${path}.${safeKey}`;
      scanString(k, childPath);
      collectHiddenUnicodeFields(v, childPath, fields, codePoints);
    }
  }
}

export type DecodePartResult =
  | { ok: true; value: unknown; text: string }
  | { ok: false; code: 'INVALID_BASE64URL' | 'INVALID_UTF8' | 'INVALID_JSON'; message: string };

/**
 * Decodes a single base64url-encoded UTF-8 JSON segment strictly.
 * Ported from the original single-file prototype with structured error codes.
 */
export function decodePart(segment: string): DecodePartResult {
  if (!BASE64URL_SEGMENT_REGEX.test(segment) || segment.length % 4 === 1) {
    return {
      ok: false,
      code: 'INVALID_BASE64URL',
      message: 'Malformed base64url segment.',
    };
  }

  let bytes: Uint8Array;
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    return {
      ok: false,
      code: 'INVALID_BASE64URL',
      message: 'Malformed base64url segment.',
    };
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      code: 'INVALID_UTF8',
      message: 'Segment does not contain valid UTF-8 bytes.',
    };
  }

  try {
    return { ok: true, value: JSON.parse(text) as unknown, text };
  } catch {
    return {
      ok: false,
      code: 'INVALID_JSON',
      message: 'Segment is not valid JSON.',
    };
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * A NumericDate is seconds (RFC 7519 §2). Above this it reads as a year past 5000, so a value this
 * large is almost always milliseconds: Date.now() pasted where Date.now() / 1000 was meant.
 */
export const IDN01_LIKELY_MS_THRESHOLD = 1e11;

/** The date a NumericDate gives when read as milliseconds, or null when it does not look like milliseconds. */
export function millisecondReading(raw: unknown): string | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= IDN01_LIKELY_MS_THRESHOLD) return null;
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function formatNumericDate(
  claims: Record<string, unknown>,
  key: string,
): { text: string; validNumber: number | null; invalid: boolean } {
  const raw = claims[key];
  if (raw === undefined) {
    return { text: 'Not present', validNumber: null, invalid: false };
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return {
      text: 'Invalid NumericDate (must be a finite number of seconds)',
      validNumber: null,
      invalid: true,
    };
  }
  const date = new Date(raw * 1000);
  if (!Number.isFinite(date.getTime())) {
    return {
      text: 'Outside supported date range',
      validNumber: null,
      invalid: true,
    };
  }
  return { text: date.toISOString(), validNumber: raw, invalid: false };
}

/**
 * Pure local JWT/JWS decoder ported from the original single-file prototype.
 * Decodes header and claims only — never verifies signatures or trust.
 */
export function inspectJwt(input: JwtInput, options: JwtOptions = {}): ToolResult<JwtOutput> {
  const byteLength = new TextEncoder().encode(input.token).byteLength;
  if (byteLength > IDN01_MAX_INPUT_BYTES) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INPUT_TOO_LARGE',
          path: 'token',
          message: `Input exceeds the ${Math.round(IDN01_MAX_INPUT_BYTES / 1024)} KiB limit.`,
        },
      ],
    };
  }

  const { token: trimmed, prefixRemoved } = stripAuthorizationPrefix(input.token);
  if (!trimmed) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'EMPTY_INPUT',
          path: 'token',
          message: 'Paste a 3-part JWS/JWT token (header.payload.signature).',
        },
      ],
    };
  }

  const parts = trimmed.split('.');
  if (parts.length === 5) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'JWE_NOT_SUPPORTED',
          path: 'token',
          message: 'Encrypted 5-part JWE tokens are not supported. Expected a 3-part JWS/JWT.',
        },
      ],
    };
  }

  if (parts.length !== 3 || parts[0] === undefined || parts[1] === undefined || parts[2] === undefined) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INVALID_JWT_FORMAT',
          path: 'token',
          message: 'Expected a 3-part JWS/JWT (header.payload.signature). Encrypted 5-part JWE tokens are not supported.',
        },
      ],
    };
  }

  if (!BASE64URL_SIGNATURE_REGEX.test(parts[2]) || (parts[2].length > 0 && parts[2].length % 4 === 1)) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INVALID_SIGNATURE_ENCODING',
          path: 'token',
          message: 'Signature segment is not a valid unpadded base64url encoding.',
        },
      ],
    };
  }

  const decodedHeader = decodePart(parts[0]);
  if (!decodedHeader.ok) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: decodedHeader.code,
          path: 'token',
          message: `Header error: ${decodedHeader.message} Header and payload must be base64url-encoded UTF-8 JSON.`,
        },
      ],
    };
  }

  const decodedClaims = decodePart(parts[1]);
  if (!decodedClaims.ok) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: decodedClaims.code,
          path: 'token',
          message: `Payload error: ${decodedClaims.message} Header and payload must be base64url-encoded UTF-8 JSON.`,
        },
      ],
    };
  }

  if (!isPlainObject(decodedHeader.value) || !isPlainObject(decodedClaims.value)) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'NON_OBJECT_SEGMENT',
          path: 'token',
          message: 'Header and claims must be JSON objects.',
        },
      ],
    };
  }

  const headerText = formatSegment(decodedHeader.text);
  const claimsText = formatSegment(decodedClaims.text);
  if (!headerText.ok) return segmentError('Header', headerText);
  if (!claimsText.ok) return segmentError('Payload', claimsText);

  const header = decodedHeader.value;
  const claims = decodedClaims.value;
  const now = options.nowEpochSeconds ?? Date.now() / 1000;

  const exp = formatNumericDate(claims, 'exp');
  const nbf = formatNumericDate(claims, 'nbf');
  const iat = formatNumericDate(claims, 'iat');

  const diagnostics: Diagnostic[] = [
    {
      level: 'warning',
      code: 'SIGNATURE_NOT_VERIFIED',
      message: 'Signature, issuer, audience, nonce and authorization are NOT verified.',
    },
    ...repeatedNames('header', decodedHeader.text),
    ...repeatedNames('claims', decodedClaims.text),
  ];
  if (prefixRemoved) {
    diagnostics.push({
      level: 'info',
      code: 'AUTH_PREFIX_REMOVED',
      path: 'token',
      message: 'Removed the leading "Authorization:" / "Bearer " text and decoded the token after it.',
    });
  }

  if (exp.invalid) {
    diagnostics.push({
      level: 'warning',
      code: 'INVALID_NUMERIC_DATE',
      path: 'claims.exp',
      message: `exp claim is invalid: ${exp.text}.`,
    });
  }
  if (nbf.invalid) {
    diagnostics.push({
      level: 'warning',
      code: 'INVALID_NUMERIC_DATE',
      path: 'claims.nbf',
      message: `nbf claim is invalid: ${nbf.text}.`,
    });
  }
  if (iat.invalid) {
    diagnostics.push({
      level: 'warning',
      code: 'INVALID_NUMERIC_DATE',
      path: 'claims.iat',
      message: `iat claim is invalid: ${iat.text}.`,
    });
  }

  for (const [key, label] of [
    ['exp', 'expiry'],
    ['nbf', 'not-before'],
    ['iat', 'issued-at'],
  ] as const) {
    const asMs = millisecondReading(claims[key]);
    if (asMs === null) continue;
    diagnostics.push({
      level: 'warning',
      code: 'LIKELY_MILLISECONDS',
      path: `claims.${key}`,
      message: `${key} looks like milliseconds, not seconds: read as seconds it is past the year 5000. JWT dates are whole seconds since 1970. As milliseconds this ${label} date is ${asMs}; the issuer should divide by 1000.`,
    });
  }

  const alg = header.alg;
  const isAlgNone = typeof alg === 'string' && alg.trim().toLowerCase() === 'none';
  if (isAlgNone) {
    diagnostics.push({
      level: 'warning',
      code: 'ALG_NONE',
      path: 'header.alg',
      message: `The header says alg "${alg}": this token is unsigned${parts[2].length > 0 ? ', whatever the signature segment holds' : ''}. Anyone can write one. A verifier must reject it wherever a signed token is expected.`,
    });
  } else if (parts[2].length === 0) {
    diagnostics.push({
      level: 'warning',
      code: 'EMPTY_SIGNATURE',
      path: 'signature',
      message: 'Signature segment is empty even though header.alg is not "none". A signed JWS must include a non-empty signature.',
    });
  }

  const hiddenFields = new Set<string>();
  const hiddenCodePoints = new Set<string>();
  collectHiddenUnicodeFields(header, 'header', hiddenFields, hiddenCodePoints);
  collectHiddenUnicodeFields(claims, 'claims', hiddenFields, hiddenCodePoints);
  if (hiddenFields.size > 0) {
    const fieldList = [...hiddenFields];
    const shownFields = fieldList.slice(0, 5).join(', ');
    const more = fieldList.length > 5 ? ` and ${fieldList.length - 5} more` : '';
    const codes = [...hiddenCodePoints].slice(0, 6).join(', ');
    diagnostics.push({
      level: 'warning',
      code: 'HIDDEN_UNICODE_CHARS',
      path: fieldList[0],
      message: `Hidden direction-control or zero-width characters (${codes}) found in ${shownFields}${more}. They are shown as \\uXXXX escapes in the decoded JSON so values cannot be visually spoofed.`,
    });
  }

  const expiryObservation =
    exp.validNumber !== null
      ? now >= exp.validNumber
        ? 'Expiry timestamp is in the past'
        : 'Expiry timestamp is in the future'
      : 'No usable expiry claim';

  const notBeforeObservation =
    nbf.validNumber !== null
      ? now < nbf.validNumber
        ? 'Not-before timestamp is in the future'
        : 'Not-before timestamp is in the past'
      : 'No usable not-before claim';

  return {
    ok: true,
    output: {
      warning:
        'Decoded only. Signature, issuer, audience, nonce and authorization are NOT verified. Never treat these claims as trusted.',
      signatureVerified: false,
      signaturePresent: parts[2].length > 0,
      header,
      claims,
      headerJson: headerText.json,
      claimsJson: claimsText.json,
      expiry: exp.text,
      notBefore: nbf.text,
      issuedAt: iat.text,
      expiryObservation,
      notBeforeObservation,
    },
    diagnostics,
  };
}

// ---------------------------------------------------------------------------------------------
// Chart helpers (#140). Lengths and times only: no token text leaves these functions.
// ---------------------------------------------------------------------------------------------

export interface SegmentLengths {
  header: number;
  payload: number;
  signature: number;
}

/** Characters in each base64url segment of a 3-part token, or null when it is not 3 parts. */
export function segmentLengths(token: string): SegmentLengths | null {
  const parts = stripAuthorizationPrefix(token).token.split('.');
  if (parts.length !== 3) return null;
  return { header: parts[0]!.length, payload: parts[1]!.length, signature: parts[2]!.length };
}

export type LifetimeKey = 'iat' | 'nbf' | 'now' | 'exp';

export interface Lifetime {
  /** Earliest of iat and nbf, in Unix seconds. */
  start: number;
  /** exp, in Unix seconds. */
  end: number;
  now: number;
  /** The span to draw: the lifetime, stretched to include now. */
  domain: { start: number; end: number };
  marks: { key: LifetimeKey; at: number }[];
  state: 'valid' | 'expired' | 'not-yet-valid';
  /** Share of the lifetime gone by now, 0 to 100. */
  elapsedPercent: number;
}

const numericDate = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && Number.isFinite(new Date(v * 1000).getTime()) ? v : null);

/**
 * Where now falls in the token's lifetime, from iat or nbf (whichever is earlier) to exp. Null
 * without a valid exp and at least one of iat and nbf before it.
 */
export function tokenLifetime(claims: Record<string, unknown>, nowSeconds: number): Lifetime | null {
  const exp = numericDate(claims.exp);
  const iat = numericDate(claims.iat);
  const nbf = numericDate(claims.nbf);
  const starts = [iat, nbf].filter((v): v is number => v !== null && v < (exp ?? -Infinity));
  if (exp === null || !starts.length || !Number.isFinite(nowSeconds)) return null;
  const start = Math.min(...starts);
  const state = nowSeconds >= exp ? 'expired' : nbf !== null && nowSeconds < nbf ? 'not-yet-valid' : 'valid';
  const marks: Lifetime['marks'] = [];
  if (iat !== null) marks.push({ key: 'iat', at: iat });
  if (nbf !== null) marks.push({ key: 'nbf', at: nbf });
  marks.push({ key: 'now', at: nowSeconds }, { key: 'exp', at: exp });
  marks.sort((a, b) => a.at - b.at);
  const elapsed = ((nowSeconds - start) / (exp - start)) * 100;
  const markTimes = marks.map((m) => m.at);
  return {
    start,
    end: exp,
    now: nowSeconds,
    domain: { start: Math.min(...markTimes), end: Math.max(...markTimes) },
    marks,
    state,
    elapsedPercent: Math.round(Math.min(100, Math.max(0, elapsed)) * 10) / 10,
  };
}
