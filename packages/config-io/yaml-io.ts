/**
 * Reusable data-only YAML 1.2 Core Schema wrapper (shared with future SWE-03).
 * Uses pinned `yaml@2.9.1` with strict core schema, no custom tags, exact BigInt
 * integers, duplicate-key rejection, alias-expansion / billion-laughs protection,
 * and AST inspection for comments, anchors/aliases, non-string keys, and unquoted
 * YAML 1.1 boolean words (yes/no/on/off).
 * Pure TypeScript, no DOM.
 */
import {
  Document,
  LineCounter,
  Pair,
  Scalar,
  YAMLMap,
  YAMLSeq,
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parseAllDocuments,
  type Alias,
  type ParsedNode,
  type ScalarTag,
} from 'yaml';
import { exactText, isRounded } from '@dataopskit/config-io/decimal';
import {
  ConfigParseError,
  isConfigDate,
  isConfigFloat,
  isConfigInt,
  isConfigMap,
  MAX_DEPTH,
  MAX_VALUES,
  type ConfigMap,
  type ConfigValue,
} from '@dataopskit/config-io/types';

export const MAX_ALIAS_EXPANSIONS = 100;
export const MAX_EXPANDED_VALUES = MAX_VALUES;
/** The most text aliases may add, in UTF-8 bytes. Without it, 1 MiB with one long value and 99 aliases becomes 90 MiB. */
export const MAX_ALIAS_TEXT_BYTES = 8 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

const CORE_TAGS = new Set([
  'tag:yaml.org,2002:str',
  'tag:yaml.org,2002:null',
  'tag:yaml.org,2002:bool',
  'tag:yaml.org,2002:int',
  'tag:yaml.org,2002:float',
  'tag:yaml.org,2002:seq',
  'tag:yaml.org,2002:map',
]);

const YAML_11_BOOL_WORDS = /^(?:yes|no|on|off)$/i;
/** Text that is a number only in YAML 1.1: base 60 (12:30:45 is 45045), digit groups (1_000) and binary (0b101). */
const YAML_11_NUMBER =
  /^(?:[-+]_*)?(?:0b[01_]+|0x[\da-f_]+|\d[\d_,]*(?::[0-5]?\d)*(?:\.[\d_]*)?(?:e[-+]?\d+)?|\._*\d[\d_]*(?:e[-+]?\d+)?)$/i;
const YAML_11_DATE =
  /^\d{4}-\d\d?-\d\d?(?:(?:t|[ \t]+)\d\d?:\d\d:\d\d(?:\.\d*)?(?:[ \t]*(?:z|[-+]\d\d?(?::\d\d)?))?)?$/i;
/** YAML 1.1 also gives y and n (booleans) and = (a default value) a meaning. */
const YAML_11_OTHER = /^(?:[yn]|=)$/i;

const isYaml11NumberOrDate = (text: string) => YAML_11_NUMBER.test(text) || YAML_11_DATE.test(text);
/** True when a YAML 1.1 reader such as PyYAML would not read this unquoted text as text. */
const needsYaml11Quotes = (text: string) =>
  YAML_11_BOOL_WORDS.test(text) || YAML_11_OTHER.test(text) || isYaml11NumberOrDate(text);

export interface YamlReadReport {
  documents: ConfigValue[];
  hasComments: boolean;
  anchorCount: number;
  aliasExpansionCount: number;
  nonStringKeys: string[];
  yaml11Booleans: string[];
  /** Unquoted text that YAML 1.1 readers take for a number or date. */
  yaml11Types: { count: number; firstLine: number | null };
}

/** A number written digit for digit. The yaml library would print the 64-bit float instead. */
class ExactFloat {
  constructor(readonly text: string) {}
}
const EXACT_FLOAT: ScalarTag = {
  tag: 'tag:yaml.org,2002:float',
  default: true,
  identify: (value) => value instanceof ExactFloat,
  resolve: (text) => text,
  stringify: ({ value }) => (value as ExactFloat).text,
};

export interface YamlWriteReport {
  text: string;
  tomlDatesConverted: number;
}

function posFromNode(
  node: { range?: [number, number, number] | [number, number] | null } | null | undefined,
  lineCounter: LineCounter,
): { line?: number; column?: number } {
  const start = node?.range?.[0];
  if (typeof start !== 'number') return {};
  const pos = lineCounter.linePos(start);
  return { line: pos.line, column: pos.col };
}

function formatLocation(line?: number, column?: number): string {
  if (typeof line === 'number' && typeof column === 'number') {
    return `Line ${line}, column ${column}: `;
  }
  return '';
}

function stringifyNonStringKey(value: ConfigValue): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return value;
  if (isConfigInt(value)) return value.value.toString();
  if (isConfigFloat(value)) {
    if (isRounded(value)) return exactText(value.raw);
    return Number.isFinite(value.value) ? String(value.value) : value.raw;
  }
  if (isConfigDate(value)) return value.iso;
  if (Array.isArray(value)) return `[${value.map(stringifyNonStringKey).join(', ')}]`;
  if (isConfigMap(value)) {
    const entries: string[] = [];
    for (const [k, v] of value.entries()) entries.push(`${k}: ${stringifyNonStringKey(v)}`);
    return `{${entries.join(', ')}}`;
  }
  return String(value);
}

const STACK_OVERFLOW_RE = /maximum call stack|stack overflow|too much recursion/i;

/**
 * Parse YAML text using YAML 1.2 Core Schema (data-only, no custom tags, no code).
 */
export function parseYamlDocuments(rawText: string): YamlReadReport {
  const lineCounter = new LineCounter();
  let rawDocs: ReturnType<typeof parseAllDocuments>;
  try {
    rawDocs = parseAllDocuments(rawText, {
      version: '1.2',
      schema: 'core',
      resolveKnownTags: false,
      customTags: null,
      merge: false,
      intAsBigInt: true,
      uniqueKeys: true,
      strict: true,
      prettyErrors: false,
      lineCounter,
      logLevel: 'silent',
    });
  } catch (err) {
    if (err instanceof RangeError || (err instanceof Error && STACK_OVERFLOW_RE.test(err.message))) {
      throw new ConfigParseError('DEPTH_LIMIT', `YAML nesting exceeds the ${MAX_DEPTH}-level limit.`);
    }
    throw err;
  }

  // Drop empty trailing documents created by an explicit `...` followed only by whitespace/comments.
  const docs = rawDocs.filter((doc, idx) => {
    if (doc.errors.length > 0 || doc.warnings.length > 0) return true;
    if (doc.contents !== null) return true;
    // Keep a single document if the entire input is only `null` or comments; drop extra empty trailing docs.
    return rawDocs.length === 1 && idx === 0;
  });

  if (docs.length === 0) {
    throw new ConfigParseError('EMPTY_INPUT', 'YAML input is empty.');
  }

  let hasComments = false;
  let anchorCount = 0;
  let aliasExpansionCount = 0;
  const nonStringKeys: string[] = [];
  const seenNonStringKeys = new Set<string>();
  const yaml11Booleans: string[] = [];
  const yaml11Types: YamlReadReport['yaml11Types'] = { count: 0, firstLine: null };
  const seenYaml11 = new Set<string>();

  const recordNonStringKey = (sample: string) => {
    if (!seenNonStringKeys.has(sample) && nonStringKeys.length < 5) {
      seenNonStringKeys.add(sample);
      nonStringKeys.push(sample);
    }
  };

  const recordYaml11 = (word: string, line?: number) => {
    const label = typeof line === 'number' ? `"${word}" (line ${line})` : `"${word}"`;
    if (!seenYaml11.has(label) && yaml11Booleans.length < 6) {
      seenYaml11.add(label);
      yaml11Booleans.push(label);
    }
  };

  const documents: ConfigValue[] = [];
  let expandedValues = 0;
  let aliasTextBytes = 0;
  /** The alias in the source that is being expanded, however many it leads to. */
  let expanding: Alias | null = null;

  /** Counts a value or key each time an alias repeats it, before anything joins the copies into one text. */
  function countAliasText(text: string): void {
    if (!expanding) return;
    aliasTextBytes += utf8Encoder.encode(text).byteLength;
    if (aliasTextBytes <= MAX_ALIAS_TEXT_BYTES) return;
    const { line, column } = posFromNode(expanding, lineCounter);
    throw new ConfigParseError(
      'EXPANSION_LIMIT',
      `${formatLocation(line, column)}YAML aliases add more than ${MAX_ALIAS_TEXT_BYTES / (1024 * 1024)} MiB of text once expanded. Use fewer aliases, or give them less to repeat.`,
      line,
      column,
    );
  }

  for (const doc of docs) {
    if (doc.commentBefore || doc.comment) hasComments = true;

    if (doc.errors.length > 0) {
      if (doc.errors.some((e) => e.code === 'RESOURCE_EXHAUSTION' || STACK_OVERFLOW_RE.test(e.message))) {
        throw new ConfigParseError('DEPTH_LIMIT', `YAML nesting exceeds the ${MAX_DEPTH}-level limit.`);
      }
      const err = doc.errors[0]!;
      const start = err.pos?.[0];
      const pos = typeof start === 'number' ? lineCounter.linePos(start) : undefined;
      const isDup = err.code === 'DUPLICATE_KEY';
      throw new ConfigParseError(
        isDup ? 'DUPLICATE_KEY' : 'INVALID_YAML',
        `${formatLocation(pos?.line, pos?.col)}${err.message}`,
        pos?.line,
        pos?.col,
      );
    }

    for (const warn of doc.warnings) {
      if (warn.code === 'TAG_RESOLVE_FAILED') {
        const start = warn.pos?.[0];
        const pos = typeof start === 'number' ? lineCounter.linePos(start) : undefined;
        throw new ConfigParseError(
          'UNSUPPORTED_YAML_TAG',
          `${formatLocation(pos?.line, pos?.col)}Unsupported custom YAML tag: ${warn.message}`,
          pos?.line,
          pos?.col,
        );
      }
    }

    // Single document-order pass: inspect comments, tags, YAML 1.1 plain scalars, and bind
    // each alias to the most recent preceding anchor in document order (YAML 1.2 §6.9.2).
    const currentAnchors = new Map<string, ParsedNode>();
    const resolvedAliases = new Map<object, ParsedNode>();

    function bindAndScan(node: unknown, depth: number): void {
      if (!node || typeof node !== 'object') return;
      if (depth > MAX_DEPTH + 16) return;

      if (isNode(node)) {
        if (node.commentBefore || node.comment) hasComments = true;
        if ('tag' in node && typeof node.tag === 'string' && node.tag && !CORE_TAGS.has(node.tag)) {
          const { line, column } = posFromNode(node, lineCounter);
          throw new ConfigParseError(
            'UNSUPPORTED_YAML_TAG',
            `${formatLocation(line, column)}Unsupported YAML tag "${node.tag}". Only YAML 1.2 Core Schema data types are allowed.`,
            line,
            column,
          );
        }
      }

      if (isAlias(node)) {
        const target = currentAnchors.get(node.source);
        if (!target) {
          const { line, column } = posFromNode(node, lineCounter);
          throw new ConfigParseError(
            'INVALID_YAML',
            `${formatLocation(line, column)}Unresolved YAML alias "*${node.source}" (anchor must be defined before it is referenced).`,
            line,
            column,
          );
        }
        resolvedAliases.set(node, target);
        return;
      }

      if (isNode(node) && 'anchor' in node && typeof node.anchor === 'string' && node.anchor) {
        anchorCount++;
        currentAnchors.set(node.anchor, node as ParsedNode);
      }

      if (isScalar(node)) {
        if (
          typeof node.value === 'string' &&
          (node.type === Scalar.PLAIN || !node.type)
        ) {
          if (YAML_11_BOOL_WORDS.test(node.value)) {
            const { line } = posFromNode(node, lineCounter);
            recordYaml11(node.value, line);
          } else if (isYaml11NumberOrDate(node.value)) {
            yaml11Types.firstLine ??= posFromNode(node, lineCounter).line ?? null;
            yaml11Types.count++;
          }
        }
      } else if (isSeq(node)) {
        for (const item of node.items) bindAndScan(item, depth + 1);
      } else if (isMap(node)) {
        for (const pair of node.items) {
          bindAndScan(pair.key, depth + 1);
          bindAndScan(pair.value, depth + 1);
        }
      }
    }

    bindAndScan(doc.contents, 0);

    // Track cycles by target AST node identity so reused anchor names never collide.
    const activeNodes = new Set<object>();

    function toConfigValue(node: unknown, depth: number): ConfigValue {
      if (++expandedValues > MAX_EXPANDED_VALUES) {
        throw new ConfigParseError(
          'VALUE_LIMIT',
          `Expanded YAML document exceeds the ${MAX_EXPANDED_VALUES.toLocaleString('en-US')} value limit (check for deeply nested structures or large alias expansions).`,
        );
      }
      if (depth > MAX_DEPTH) {
        throw new ConfigParseError('DEPTH_LIMIT', `YAML nesting exceeds the ${MAX_DEPTH}-level limit.`);
      }
      if (node === null || node === undefined) return null;

      if (isAlias(node)) {
        aliasExpansionCount++;
        if (aliasExpansionCount > MAX_ALIAS_EXPANSIONS) {
          const { line, column } = posFromNode(node, lineCounter);
          throw new ConfigParseError(
            'ALIAS_LIMIT',
            `${formatLocation(line, column)}YAML alias expansion limit exceeded (max ${MAX_ALIAS_EXPANSIONS} alias expansions to prevent exponential expansion attacks).`,
            line,
            column,
          );
        }
        const target = resolvedAliases.get(node);
        if (!target) {
          const { line, column } = posFromNode(node, lineCounter);
          throw new ConfigParseError(
            'INVALID_YAML',
            `${formatLocation(line, column)}Unresolved YAML alias "*${node.source}".`,
            line,
            column,
          );
        }
        if (activeNodes.has(target)) {
          const { line, column } = posFromNode(node, lineCounter);
          throw new ConfigParseError(
            'ALIAS_LIMIT',
            `${formatLocation(line, column)}Cyclic YAML alias "*${node.source}" cannot be expanded into a finite tree.`,
            line,
            column,
          );
        }
        const outermost = expanding === null;
        if (outermost) expanding = node;
        const value = toConfigValue(target, depth + 1);
        if (outermost) expanding = null;
        return value;
      }

      if (isScalar(node)) {
        const val = node.value;
        countAliasText(typeof val === 'string' ? val : (node.source ?? ''));
        if (val === null || val === undefined) return null;
        if (typeof val === 'boolean' || typeof val === 'string') return val;
        if (typeof val === 'bigint') {
          return { kind: 'int', value: val, raw: node.source ?? val.toString() };
        }
        if (typeof val === 'number') {
          return {
            kind: 'float',
            value: val,
            raw: node.source ?? (Number.isNaN(val) ? '.nan' : !Number.isFinite(val) ? (val < 0 ? '-.inf' : '.inf') : String(val)),
          };
        }
        return String(val);
      }

      if (isSeq(node)) {
        activeNodes.add(node);
        try {
          return node.items.map((item) => toConfigValue(item, depth + 1));
        } finally {
          activeNodes.delete(node);
        }
      }

      if (isMap(node)) {
        activeNodes.add(node);
        try {
          const map: ConfigMap = new Map();
          for (const pair of node.items) {
            const keyNode = pair.key;
            const keyVal = toConfigValue(keyNode, depth + 1);
            let keyStr: string;
            if (typeof keyVal === 'string') {
              keyStr = keyVal;
            } else {
              keyStr = stringifyNonStringKey(keyVal);
              recordNonStringKey(keyStr);
            }
            if (map.has(keyStr)) {
              const { line, column } = posFromNode(isNode(keyNode) ? keyNode : null, lineCounter);
              throw new ConfigParseError(
                'DUPLICATE_KEY',
                `${formatLocation(line, column)}Duplicate mapping key ${JSON.stringify(keyStr)} (after converting non-string keys to strings).`,
                line,
                column,
              );
            }
            map.set(keyStr, toConfigValue(pair.value, depth + 1));
          }
          return map;
        } finally {
          activeNodes.delete(node);
        }
      }

      return null;
    }

    documents.push(toConfigValue(doc.contents, 0));
  }

  // Reject a completely blank/comment-only input where the only doc is null and there are no non-comment tokens.
  if (documents.length === 1 && documents[0] === null) {
    const stripped = rawText
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*#.*$/, '').trim())
      .join('');
    if (!stripped) {
      throw new ConfigParseError('EMPTY_INPUT', 'YAML input contains only comments or whitespace.');
    }
  }

  return {
    documents,
    hasComments,
    anchorCount,
    aliasExpansionCount,
    nonStringKeys,
    yaml11Booleans,
    yaml11Types,
  };
}

/**
 * Serialize one or more ConfigValue documents into YAML 1.2 text, preserving exact
 * BigInt integers and quoting text that YAML 1.1 reads as another type (yes, 12:30:45,
 * 2024-01-01, 1_000) so PyYAML consumers read it as text.
 */
export function stringifyYamlDocuments(documents: ConfigValue[], indent: 2 | 4): YamlWriteReport {
  let tomlDatesConverted = 0;

  function toNode(value: ConfigValue): Scalar | YAMLMap | YAMLSeq {
    if (value === null || typeof value === 'boolean') {
      return new Scalar(value);
    }
    if (typeof value === 'string') {
      const scalar = new Scalar(value);
      // As a value, "<<" makes PyYAML refuse the file.
      if (needsYaml11Quotes(value) || value === '<<') {
        scalar.type = Scalar.QUOTE_DOUBLE;
      }
      return scalar;
    }
    if (isConfigInt(value)) {
      return new Scalar(value.value);
    }
    if (isConfigFloat(value)) {
      if (isRounded(value)) return new Scalar(new ExactFloat(exactText(value.raw)));
      const scalar = new Scalar(value.value);
      // Preserve float type for integer-valued floats (e.g. 1.0 -> 1.0, not integer 1).
      if (Number.isFinite(value.value) && Number.isInteger(value.value)) {
        scalar.minFractionDigits = 1;
      }
      return scalar;
    }
    if (isConfigDate(value)) {
      tomlDatesConverted++;
      const scalar = new Scalar(value.iso);
      scalar.type = Scalar.QUOTE_DOUBLE;
      return scalar;
    }
    if (Array.isArray(value)) {
      const seq = new YAMLSeq();
      for (const item of value) seq.items.push(toNode(item));
      return seq;
    }
    if (isConfigMap(value)) {
      const map = new YAMLMap();
      for (const [k, v] of value.entries()) {
        const keyScalar = new Scalar(k);
        // "<<" stays unquoted as a key, so a merge in the input is still a merge in the output.
        if (needsYaml11Quotes(k)) {
          keyScalar.type = Scalar.QUOTE_DOUBLE;
        }
        map.items.push(new Pair(keyScalar, toNode(v)));
      }
      return map;
    }
    return new Scalar(null);
  }

  const parts = documents.map((docValue) => {
    const doc = new Document(undefined, { customTags: (tags) => [EXACT_FLOAT, ...tags] });
    doc.contents = toNode(docValue);
    return doc.toString({ indent, lineWidth: 0 });
  });

  const text = parts.length === 1 ? parts[0]! : parts.map((p) => `---\n${p}`).join('');
  return { text, tomlDatesConverted };
}
