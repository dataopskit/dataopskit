import type { ToolResult } from '@dataopskit/core';
export const MAX_INPUT_BYTES = 2 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 6 * 1024 * 1024;
export interface CodecInput {
  text: string;
}
export interface CodecOptions {
  direction: 'encode' | 'decode';
  variant: 'base64' | 'base64url' | 'url' | 'form';
  padding: boolean;
  stripWhitespace: boolean;
  rfc3986: boolean;
}
export interface CodecOutput {
  text: string;
  inputBytes: number;
  outputBytes: number;
  direction: CodecOptions['direction'];
  variant: CodecOptions['variant'];
}
const encoder = new TextEncoder();
const alphabet =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
class CodecError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
export function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (c >= 0xdc00 && c <= 0xdfff) return false;
  }
  return true;
}
function to64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 32768)
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 32768)));
  return btoa(chunks.join(''));
}
function from64(text: string, url: boolean, strip: boolean): Uint8Array {
  const raw = strip ? text.replace(/[ \t\r\n\f\v]/g, '') : text;
  const pattern = url
    ? /^([A-Za-z0-9_-]*)(={0,2})$/
    : /^([A-Za-z0-9+/]*)(={0,2})$/;
  const match = pattern.exec(raw);
  if (!match)
    throw new CodecError(
      'INVALID_BASE64',
      'Invalid alphabet, whitespace or padding. Choose the correct Base64 variant; enable ASCII-whitespace stripping only if intended.',
    );
  const body = match[1]!,
    pad = match[2]!,
    mod = body.length % 4;
  if (mod === 1)
    throw new CodecError(
      'INVALID_BASE64_LENGTH',
      'A Base64 body cannot have length 1 modulo 4.',
    );
  if (
    pad &&
    (raw.length % 4 !== 0 || (pad.length === 2 ? mod !== 2 : mod !== 3))
  )
    throw new CodecError(
      'INVALID_BASE64_PADDING',
      'Padding must be canonical: two = after two symbols, or one = after three.',
    );
  if (!url && !pad && mod !== 0)
    throw new CodecError(
      'MISSING_BASE64_PADDING',
      'Standard Base64 requires padding. Choose Base64URL to accept an unpadded value.',
    );
  const normalized = body.replace(/-/g, '+').replace(/_/g, '/');
  const last = normalized.length ? alphabet.indexOf(normalized.at(-1)!) : 0;
  if ((mod === 2 && (last & 15) !== 0) || (mod === 3 && (last & 3) !== 0))
    throw new CodecError(
      'NON_CANONICAL_BASE64',
      'Unused trailing bits must be zero; this input is not canonical Base64.',
    );
  const binary = atob(normalized + '='.repeat((4 - mod) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}
function percentBytes(
  text: string,
  form: boolean,
  inputBytes: number,
): Uint8Array {
  const raw = form ? text.replace(/\+/g, ' ') : text;
  const bytes = new Uint8Array(inputBytes);
  let at = 0,
    start = 0;
  for (let i = 0; i < raw.length; i++)
    if (raw[i] === '%') {
      if (i > start) {
        const part = encoder.encode(raw.slice(start, i));
        bytes.set(part, at);
        at += part.length;
      }
      const hex = raw.slice(i + 1, i + 3);
      if (!/^[0-9a-fA-F]{2}$/.test(hex))
        throw new CodecError(
          'INVALID_PERCENT_ENCODING',
          'Every % must be followed by two hexadecimal digits.',
        );
      bytes[at++] = parseInt(hex, 16);
      i += 2;
      start = i + 1;
    }
  if (start < raw.length) {
    const part = encoder.encode(raw.slice(start));
    bytes.set(part, at);
    at += part.length;
  }
  return bytes.subarray(0, at);
}
/** UTF-8 text codec only. Data stays text; decoded output is never interpreted as HTML, a URL, or code. */
export function transformText(
  input: CodecInput,
  options: CodecOptions,
): ToolResult<CodecOutput> {
  const error = (code: string, message: string): ToolResult<CodecOutput> => ({
    ok: false,
    diagnostics: [{ level: 'error', code, message }],
  });
  if (input.text.length > MAX_INPUT_BYTES)
    return error('INPUT_LIMIT', 'Input exceeds 2 MiB of UTF-8 text.');
  if (!wellFormed(input.text))
    return error(
      'INVALID_UNICODE',
      'Input contains an unpaired UTF-16 surrogate. Use well-formed Unicode text.',
    );
  const bytes = encoder.encode(input.text);
  if (bytes.length > MAX_INPUT_BYTES)
    return error('INPUT_LIMIT', 'Input exceeds 2 MiB of UTF-8 text.');
  if (
    !['encode', 'decode'].includes(options.direction) ||
    !['base64', 'base64url', 'url', 'form'].includes(options.variant) ||
    [options.padding, options.stripWhitespace, options.rfc3986].some(
      (x) => typeof x !== 'boolean',
    )
  )
    return error(
      'INVALID_OPTIONS',
      'Choose a codec variant, direction and boolean options.',
    );
  let text: string;
  try {
    if (options.direction === 'encode') {
      if (options.variant === 'base64' || options.variant === 'base64url') {
        text = to64(bytes);
        if (options.variant === 'base64url') {
          text = text.replace(/\+/g, '-').replace(/\//g, '_');
          if (!options.padding) text = text.replace(/=+$/, '');
        }
      } else {
        text = encodeURIComponent(input.text);
        if (options.variant === 'form')
          text = text
            .replace(
              /[!'()~]/g,
              (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
            )
            .replace(/%20/g, '+');
        else if (options.rfc3986)
          text = text.replace(
            /[!'()*]/g,
            (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
          );
      }
    } else {
      const decoded =
        options.variant === 'base64' || options.variant === 'base64url'
          ? from64(
              input.text,
              options.variant === 'base64url',
              options.stripWhitespace,
            )
          : percentBytes(input.text, options.variant === 'form', bytes.length);
      try {
        text = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(decoded);
      } catch {
        return error(
          'INVALID_UTF8',
          'Decoded bytes are not valid UTF-8 text. This tool does not decode arbitrary binary files.',
        );
      }
    }
  } catch (e) {
    if (e instanceof CodecError) return error(e.code, e.message);
    return error('CODEC_ERROR', 'This text could not be encoded or decoded.');
  }
  const outputBytes = encoder.encode(text).length;
  if (outputBytes > MAX_OUTPUT_BYTES)
    return error('OUTPUT_LIMIT', 'Output exceeds 6 MiB of UTF-8 text.');
  return {
    ok: true,
    diagnostics: [],
    output: {
      text,
      inputBytes: bytes.length,
      outputBytes,
      direction: options.direction,
      variant: options.variant,
    },
  };
}
