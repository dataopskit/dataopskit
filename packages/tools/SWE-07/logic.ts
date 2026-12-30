/**
 * Pure TypeScript logic for SWE-07: YAML ↔ JSON ↔ TOML converter with validation.
 * No DOM access. Enforced by tsconfig.logic.json.
 */
import type { Diagnostic, ToolResult } from '@dataopskit/core';
import { changesDecimal, floatText, isRounded } from '@dataopskit/config-io/decimal';
import { parseExactJson, stringifyExactJson } from '@dataopskit/config-io/json-exact';
import { OutputTooLong, parseTomlDocument, stringifyTomlFromConfig, tomlFloatText } from './toml-io.ts';
import {
  ConfigParseError,
  isConfigFloat,
  isConfigMap,
  LIVE_INPUT_BYTES,
  MAX_INPUT_BYTES,
  type ConfigFormat,
  type ConfigValue,
  type SourceFormat,
} from '@dataopskit/config-io/types';
import { parseYamlDocuments, stringifyYamlDocuments } from '@dataopskit/config-io/yaml-io';

export { LIVE_INPUT_BYTES, MAX_INPUT_BYTES } from '@dataopskit/config-io/types';
export type { ConfigFormat, SourceFormat } from '@dataopskit/config-io/types';

export interface ConverterInput {
  text: string;
}

export interface ConverterOptions {
  sourceFormat: SourceFormat;
  targetFormat: ConfigFormat;
  indent: 2 | 4;
}

export interface ConverterOutput {
  sourceFormat: ConfigFormat;
  targetFormat: ConfigFormat;
  autoDetected: boolean;
  documentCount: number;
  rootType: string;
  keyCount: number;
  inputBytes: number;
  outputBytes: number;
  formatted: string;
  sameFormat: boolean;
}

/** Indented nesting, TOML's repeated table paths and YAML aliases can all turn a small file into a huge one. */
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

export function liveSized(text: string): boolean {
  return text.length <= LIVE_INPUT_BYTES && utf8Bytes(text) <= LIVE_INPUT_BYTES;
}

function describeRootType(value: ConfigValue): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (isConfigMap(value)) return 'object / table';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'object' && 'kind' in value) {
    if (value.kind === 'int') return 'integer';
    if (value.kind === 'float') return 'number';
    if (value.kind === 'date') return 'datetime';
  }
  return typeof value;
}

function countKeys(values: ConfigValue[]): number {
  let keys = 0;
  const walk = (node: ConfigValue) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
    } else if (isConfigMap(node)) {
      keys += node.size;
      for (const val of node.values()) walk(val);
    }
  };
  for (const doc of values) walk(doc);
  return keys;
}

function hasTomlCues(text: string): boolean {
  const lines = text.split(/\r?\n/);
  let sawAssignment = false;
  let sawYamlDocOrMapping = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line === '---' || line === '...') {
      sawYamlDocOrMapping = true;
      continue;
    }
    if (/^\[{1,2}[^\]\n]+\]{1,2}\s*(?:#.*)?$/.test(line) && !line.includes(':')) {
      return true;
    }
    if (/^(?:[A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*=\s*\S/.test(line)) {
      sawAssignment = true;
      continue;
    }
    if (/^(?:-\s+\S|[A-Za-z0-9_.-]+\s*:(?:\s|$))/.test(line)) {
      sawYamlDocOrMapping = true;
    }
  }
  return sawAssignment && !sawYamlDocOrMapping;
}

// Strings (the quote opens a token), YAML's own comments, then the start of a // or block comment. A
// comment follows whitespace or punctuation, but not "key: ": a value such as //server/share is a path.
const COMMENT_STARTS = /(?<![^\s,:[{])(?:"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|'[^']*'?)|(?<!\S)#[^\r\n]*|(?=\/[/*])(?<![^\s,[\]{}])(?<!:[ \t]*)(\/\/|\/\*)/g;

/** True when the text has a // or closed block comment outside strings, as JSONC and JavaScript do. */
function hasJsonComments(text: string): boolean {
  // One lookup for all of them: searching ahead from every unclosed one takes 40 seconds at 1 MB.
  const lastClose = text.lastIndexOf('*/');
  for (const match of text.matchAll(COMMENT_STARTS)) {
    if (match[1] === '//' || (match[1] === '/*' && match.index + 2 <= lastClose)) return true;
  }
  return false;
}

function hasJsonCues(text: string): boolean {
  const trimmed = text.replace(/^\uFEFF/, '').replace(/^(?:\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)+/, '').trimEnd();
  if (!trimmed) return false;
  if (trimmed.startsWith('{')) return true;
  if (trimmed.startsWith('[')) {
    // Distinguish JSON array from TOML [section] header.
    const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? '';
    if (/^\[{1,2}[^,\n\r"]+\]{1,2}\s*(?:#.*)?$/.test(firstLine) && trimmed.includes('\n')) {
      return false;
    }
    return true;
  }
  return false;
}

interface ParsedSource {
  format: ConfigFormat;
  documents: ConfigValue[];
  hasComments: boolean;
  anchorCount: number;
  aliasExpansionCount: number;
  nonStringKeys: string[];
  yaml11Booleans: string[];
  yaml11Types?: { count: number; firstLine: number | null };
  tomlDateCount: number;
  truncatedFractionalDates: string[];
  /** TOML source only: the decimals its 64-bit floats change. */
  roundedTomlFloats: string[];
}

function parseAs(format: ConfigFormat, text: string): ParsedSource {
  if (format === 'json') {
    const value = parseExactJson(text);
    return {
      format: 'json',
      documents: [value],
      hasComments: false,
      anchorCount: 0,
      aliasExpansionCount: 0,
      nonStringKeys: [],
      yaml11Booleans: [],
      tomlDateCount: 0,
      truncatedFractionalDates: [],
      roundedTomlFloats: [],
    };
  }
  if (format === 'toml') {
    const report = parseTomlDocument(text);
    return {
      format: 'toml',
      documents: [report.value],
      hasComments: report.hasComments,
      anchorCount: 0,
      aliasExpansionCount: 0,
      nonStringKeys: [],
      yaml11Booleans: [],
      tomlDateCount: report.dateCount,
      truncatedFractionalDates: report.truncatedFractionalDates,
      roundedTomlFloats: report.roundedFloats,
    };
  }
  const report = parseYamlDocuments(text);
  return {
    format: 'yaml',
    documents: report.documents,
    hasComments: report.hasComments,
    anchorCount: report.anchorCount,
    aliasExpansionCount: report.aliasExpansionCount,
    nonStringKeys: report.nonStringKeys,
    yaml11Booleans: report.yaml11Booleans,
    yaml11Types: report.yaml11Types,
    tomlDateCount: 0,
    truncatedFractionalDates: [],
    roundedTomlFloats: [],
  };
}

/**
 * YAML accepts most text that is nearly JSON, and can change its meaning: {"a": tru} becomes the text
 * "tru", and a // comment becomes part of the next key. Warns when the text was probably meant as
 * JSON: the reader got past a quoted string or a list item before it failed, or the text has // or
 * block comments. YAML such as {a: 1} or [a, b] fails at its first word, so it gets no warning.
 */
function jsonReadAsYaml(text: string, error: ConfigParseError): Diagnostic | null {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  const line = (error.line ?? 1) - 1;
  const read = [...lines.slice(0, line), (lines[line] ?? '').slice(0, (error.column ?? 1) - 1)];
  const comments = hasJsonComments(text);
  // JSON's reader stops at a # comment, so look past any that come before the first key or item.
  const quotedStart = text.replace(/^(?:[\uFEFF\s[{]+|#[^\r\n]*)+/, '').startsWith('"');
  if (!comments && !quotedStart && !read.some((part) => /[",]/.test(part))) return null;
  return {
    level: 'warning',
    code: 'JSON_READ_AS_YAML',
    message: `This looks like JSON but isn't valid JSON, so it was read as YAML. ${error.message}${
      comments ? ' YAML reads // and /* */ comments as text, so they can end up inside keys and values.' : ''
    } Check the output, or fix the JSON. If you meant YAML, set Source format to YAML.`,
  };
}

function parseAuto(text: string): { parsed: ParsedSource; fallback: Diagnostic | null } {
  const jsonFirst = hasJsonCues(text);
  const tomlFirst = !jsonFirst && hasTomlCues(text);
  const order: ConfigFormat[] = jsonFirst
    ? ['json', 'yaml', 'toml']
    : tomlFirst
      ? ['toml', 'yaml', 'json']
      : ['yaml', 'toml', 'json'];

  let primaryError: unknown = null;

  for (let i = 0; i < order.length; i++) {
    const fmt = order[i]!;
    try {
      const parsed = parseAs(fmt, text);
      // Avoid silently swallowing malformed TOML (e.g. `a = 1\na = 2`) as a single YAML plain string.
      if (
        tomlFirst &&
        fmt === 'yaml' &&
        parsed.documents.length === 1 &&
        typeof parsed.documents[0] === 'string' &&
        primaryError
      ) {
        throw primaryError;
      }
      const fallback =
        jsonFirst && fmt === 'yaml' && primaryError instanceof ConfigParseError ? jsonReadAsYaml(text, primaryError) : null;
      return { parsed, fallback };
    } catch (err) {
      // The text is valid YAML that is too large to expand, so an error about another format would mislead.
      if (fmt === 'yaml' && err instanceof ConfigParseError && err.code === 'EXPANSION_LIMIT') throw err;
      if (i === 0) primaryError = err;
    }
  }
  throw primaryError;
}

/**
 * JSON and YAML output keeps every digit of a decimal, so the warning is about who reads it next.
 * TOML's floats are 64-bit by its specification, so a decimal that doesn't fit is rounded on the way
 * in or out, and the warning shows what it became. One warning each, with up to five examples.
 */
function decimalWarnings(parsed: ParsedSource, target: ConfigFormat): Diagnostic[] {
  const toToml = target === 'toml';
  // Source digits to the text shown for them, so each literal counts once.
  const kept = new Map<string, string>();
  const rounded = new Map<string, string>();
  const addRounded = (raw: string, value: number) => {
    const written = toToml ? tomlFloatText(value) : floatText(value);
    if (changesDecimal(raw, written)) rounded.set(raw, `${shorten(raw)} → ${written}`);
  };
  // smol-toml gives the float without its digits, so for TOML input only the scan knows the literal.
  for (const literal of parsed.roundedTomlFloats) addRounded(literal, Number(literal.replaceAll('_', '')));
  const visit = (node: ConfigValue): void => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (isConfigMap(node)) for (const child of node.values()) visit(child);
    else if (isConfigFloat(node)) {
      if (toToml) addRounded(node.raw, node.value);
      else if (isRounded(node)) kept.set(node.raw, shorten(node.raw));
    }
  };
  if (parsed.format !== 'toml') parsed.documents.forEach(visit);

  const warnings: Diagnostic[] = [];
  if (rounded.size > 0) {
    warnings.push({
      level: 'warning',
      code: 'TOML_FLOAT_ROUNDED',
      message: `TOML floats are 64-bit, so the output has ${rounded.size === 1 ? 'a different number' : `${rounded.size} different numbers`}: ${examples(rounded)}. To keep every digit, write the value as a string.`,
    });
  }
  if (kept.size > 0) {
    warnings.push({
      level: 'warning',
      code: 'LONG_DECIMAL',
      message: `Every digit of ${examples(kept)} was kept in the ${target === 'json' ? 'JSON' : 'YAML'} text, but a reader that uses 64-bit floats, as ${target === 'json' ? 'JSON.parse' : 'PyYAML'} does, may change ${kept.size === 1 ? 'it' : 'them'}.`,
    });
  }
  return warnings;
}

/** A literal can be as long as the input. */
const shorten = (raw: string) => (raw.length > 60 ? `${raw.slice(0, 60)}…` : raw);

function examples(items: ReadonlyMap<string, string>): string {
  const shown = [...items.values()].slice(0, 5);
  return shown.join(', ') + (items.size > shown.length ? ` and ${items.size - shown.length} more` : '');
}

function outputLimit(target: ConfigFormat): Diagnostic {
  return {
    level: 'error',
    code: 'OUTPUT_LIMIT',
    message: `The ${target.toUpperCase()} output is over the ${MAX_OUTPUT_BYTES / (1024 * 1024)} MiB limit. ${
      target === 'toml'
        ? 'TOML repeats the full path of every nested table, and aliases are written out in full'
        : 'Every nested level indents its lines further, and aliases are written out in full'
    }, so a small file can grow a lot. Convert a smaller part of it.`,
  };
}

export function convertConfig(
  input: ConverterInput,
  options: ConverterOptions,
): ToolResult<ConverterOutput> {
  const text = input.text ?? '';
  if (!text.trim()) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'EMPTY_INPUT',
          message: 'Paste YAML, JSON, or TOML to validate and convert.',
        },
      ],
    };
  }

  const inputBytes = utf8Bytes(text);
  if (inputBytes > MAX_INPUT_BYTES) {
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'INPUT_LIMIT',
          message: `Input is ${(inputBytes / (1024 * 1024)).toFixed(2)} MiB, exceeding the 1 MiB UTF-8 limit.`,
        },
      ],
    };
  }

  let parsed: ParsedSource;
  let fallback: Diagnostic | null = null;
  try {
    if (options.sourceFormat === 'auto') ({ parsed, fallback } = parseAuto(text));
    else parsed = parseAs(options.sourceFormat, text);
  } catch (err) {
    if (err instanceof ConfigParseError) {
      return {
        ok: false,
        diagnostics: [{ level: 'error', code: err.code, message: err.message }],
      };
    }
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'PARSE_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }

  const diagnostics: Diagnostic[] = fallback ? [fallback] : [];
  const target = options.targetFormat;
  const multiDoc = parsed.documents.length > 1;

  if (parsed.hasComments) {
    diagnostics.push({
      level: 'warning',
      code: 'COMMENTS_DROPPED',
      message:
        target === 'json'
          ? 'Comments from the source document were dropped (JSON does not support comments).'
          : 'Comments from the source document were dropped during conversion.',
    });
  }

  if (parsed.anchorCount > 0 || parsed.aliasExpansionCount > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'ANCHORS_EXPANDED',
      message: `YAML anchors (${parsed.anchorCount}) and aliases (${parsed.aliasExpansionCount} expanded) were inlined. Shared references are no longer linked in the output.`,
    });
  }

  if (parsed.nonStringKeys.length > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'NON_STRING_KEYS',
      message: `Non-string YAML mapping keys (${parsed.nonStringKeys.join(', ')}) were converted to strings.`,
    });
  }

  if (parsed.yaml11Booleans.length > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'YAML_11_BOOLEANS',
      message: `Unquoted YAML 1.1 boolean-like word(s) ${parsed.yaml11Booleans.join(', ')} were kept as text under YAML 1.2 Core Schema. YAML 1.1 parsers such as PyYAML (used by Airflow and dbt) read them as true or false — quote them if text is intended.`,
    });
  }

  if (target === 'yaml' && parsed.yaml11Types?.count) {
    const { count, firstLine } = parsed.yaml11Types;
    const many = count > 1;
    diagnostics.push({
      level: 'warning',
      code: 'YAML_11_TYPES',
      message: `${count.toLocaleString('en-US')} unquoted ${many ? 'values that YAML 1.1 reads as dates or numbers are' : 'value that YAML 1.1 reads as a date or number is'} now quoted (${many ? 'first on ' : ''}line ${firstLine}). YAML 1.2 reads ${many ? 'them' : 'it'} as text, but YAML 1.1 readers such as PyYAML turn 2024-01-01 into a date and 12:30:45 into 45045. Remove the quotes if your reader should do that.`,
    });
  }

  if (parsed.truncatedFractionalDates.length > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'TOML_FRACTIONAL_SECONDS_TRUNCATED',
      message: `TOML date/time value(s) with sub-millisecond precision (${parsed.truncatedFractionalDates.join(', ')}) were truncated to millisecond precision (3 fractional digits).`,
    });
  }

  diagnostics.push(...decimalWarnings(parsed, target));

  let formatted = '';
  let rootForStats: ConfigValue = parsed.documents[0]!;

  try {
    if (target === 'json') {
      const jsonValue: ConfigValue = multiDoc ? parsed.documents : parsed.documents[0]!;
      rootForStats = jsonValue;
      if (multiDoc) {
        diagnostics.push({
          level: 'warning',
          code: 'MULTI_DOC_WRAPPED',
          message: `Multi-document YAML (${parsed.documents.length} documents separated by ---) was wrapped in a single top-level JSON array.`,
        });
      }
      const report = stringifyExactJson(jsonValue, options.indent);
      formatted = report.text;
      if (report.largeIntegers.length > 0) {
        diagnostics.push({
          level: 'warning',
          code: 'LARGE_INTEGER_JSON',
          message: `Integer(s) outside JavaScript's exact safe range (±9,007,199,254,740,991), such as ${report.largeIntegers.join(', ')}, were kept exact in the JSON text, but JSON.parse and IEEE-754 float readers will round them.`,
        });
      }
      if (report.tomlDatesConverted > 0) {
        diagnostics.push({
          level: 'warning',
          code: 'TOML_DATES_TO_STRINGS',
          message: `${report.tomlDatesConverted} native TOML date/time value${report.tomlDatesConverted === 1 ? '' : 's'} became ISO 8601 string${report.tomlDatesConverted === 1 ? '' : 's'} in JSON.`,
        });
      }
    } else if (target === 'toml') {
      if (multiDoc) {
        return {
          ok: false,
          diagnostics: [
            {
              level: 'error',
              code: 'MULTI_DOC_TOML_UNSUPPORTED',
              message: `Multi-document YAML (${parsed.documents.length} documents) cannot be converted to TOML because TOML supports only a single root table. Split the documents or convert to JSON first.`,
            },
          ],
        };
      }
      formatted = stringifyTomlFromConfig(parsed.documents[0]!);
    } else {
      const report = stringifyYamlDocuments(parsed.documents, options.indent);
      formatted = report.text;
      if (report.tomlDatesConverted > 0) {
        diagnostics.push({
          level: 'warning',
          code: 'TOML_DATES_TO_STRINGS',
          message: `${report.tomlDatesConverted} native TOML date/time value${report.tomlDatesConverted === 1 ? '' : 's'} became quoted ISO 8601 string${report.tomlDatesConverted === 1 ? '' : 's'} in YAML 1.2 Core Schema.`,
        });
      }
    }
  } catch (err) {
    if (err instanceof OutputTooLong) return { ok: false, diagnostics: [outputLimit(target)] };
    if (err instanceof ConfigParseError) {
      return {
        ok: false,
        diagnostics: [{ level: 'error', code: err.code, message: err.message }],
      };
    }
    return {
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'CONVERT_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }

  // A text never has fewer UTF-8 bytes than characters, so the length alone rules out the largest ones.
  const outputBytes = formatted.length > MAX_OUTPUT_BYTES ? Infinity : utf8Bytes(formatted);
  if (outputBytes > MAX_OUTPUT_BYTES) return { ok: false, diagnostics: [outputLimit(target)] };

  return {
    ok: true,
    output: {
      sourceFormat: parsed.format,
      targetFormat: target,
      autoDetected: options.sourceFormat === 'auto',
      documentCount: parsed.documents.length,
      rootType: multiDoc && target === 'yaml' ? `${parsed.documents.length} YAML documents` : describeRootType(rootForStats),
      keyCount: countKeys(parsed.documents),
      inputBytes,
      outputBytes,
      formatted,
      sameFormat: parsed.format === target,
    },
    diagnostics,
  };
}
