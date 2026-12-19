/**
 * Pure TypeScript logic for SWE-07: YAML ↔ JSON ↔ TOML converter with validation.
 * No DOM access. Enforced by tsconfig.logic.json.
 */
import type { Diagnostic, ToolResult } from '@dataopskit/core';
import { parseExactJson, stringifyExactJson } from '@dataopskit/config-io/json-exact';
import { parseTomlDocument, stringifyTomlFromConfig } from './toml-io.ts';
import {
  ConfigParseError,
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

function hasJsonCues(text: string): boolean {
  const trimmed = text.replace(/^\uFEFF/, '').trim();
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
  tomlDateCount: number;
  truncatedFractionalDates: string[];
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
    tomlDateCount: 0,
    truncatedFractionalDates: [],
  };
}

function parseAuto(text: string): ParsedSource {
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
      return parsed;
    } catch (err) {
      if (i === 0) primaryError = err;
    }
  }
  throw primaryError;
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
  try {
    parsed = options.sourceFormat === 'auto' ? parseAuto(text) : parseAs(options.sourceFormat, text);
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

  const diagnostics: Diagnostic[] = [];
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

  if (parsed.truncatedFractionalDates.length > 0) {
    diagnostics.push({
      level: 'warning',
      code: 'TOML_FRACTIONAL_SECONDS_TRUNCATED',
      message: `TOML date/time value(s) with sub-millisecond precision (${parsed.truncatedFractionalDates.join(', ')}) were truncated to millisecond precision (3 fractional digits).`,
    });
  }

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
      outputBytes: utf8Bytes(formatted),
      formatted,
      sameFormat: parsed.format === target,
    },
    diagnostics,
  };
}
