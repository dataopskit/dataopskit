/**
 * DAT-12 · Data quality rule generator (spec.md). Turns DAT-01's column profile of the relation
 * "input" into draft data tests for dbt, SodaCL or Great Expectations.
 *
 * Inference is conservative and transparent: every rule says which observed facts suggested it.
 * The facts describe only the file that was inspected, never future data, so every rule is a
 * draft the user accepts or drops one by one.
 *
 * collectRuleFacts runs SQL on the engine. Everything else here is pure and deterministic:
 * inferRules(facts, options) → rules; emitRules(format, …) → text.
 */
import type { QueryEngine } from '@dataopskit/core';
import { ensureInput, INPUT_SQL, type DataDiagnostic, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { displayType, quoteIdent } from '@dataopskit/tool-dat-03/types';
import { columnKind, profileTable, type ColumnKind, type ColumnProfile } from '@dataopskit/tool-dat-01/logic';
import { tableNameFor, type CustomName } from '@dataopskit/tool-sql-07/logic';

export const FORMATS = ['dbt', 'sodacl', 'great_expectations'] as const;
export type Format = (typeof FORMATS)[number];
export const FORMAT_NAMES: Record<Format, string> = {
  dbt: 'dbt',
  sodacl: 'SodaCL',
  great_expectations: 'Great Expectations',
};

/**
 * dbt syntax generations (docs.getdbt.com):
 * - 'arguments': dbt 1.10.5 and later; test inputs nest under `arguments:` (required by Fusion).
 * - 'data_tests': dbt 1.8 to 1.10.4; the `data_tests:` key with top-level test inputs.
 * - 'tests': dbt before 1.8; the older `tests:` key.
 */
export const DBT_SYNTAXES = ['arguments', 'data_tests', 'tests'] as const;
export type DbtSyntax = (typeof DBT_SYNTAXES)[number];
export const DBT_SYNTAX_NAMES: Record<DbtSyntax, string> = {
  arguments: 'dbt 1.10.5+ (arguments:)',
  data_tests: 'dbt 1.8 – 1.10.4 (data_tests:)',
  tests: 'dbt before 1.8 (tests:)',
};

/** Bounds for the accepted-values threshold. Value sets are collected up to the upper bound once. */
export const MIN_ACCEPTED_VALUES = 2;
export const MAX_ACCEPTED_VALUES = 50;
export const DEFAULT_ACCEPTED_VALUES = 10;

const QUERY_TIMEOUT_MS = 120_000;

export type RuleKind = 'not_null' | 'unique' | 'accepted_values' | 'range';

export interface Rule {
  /** Stable within one import: kind and column position. */
  id: string;
  kind: RuleKind;
  column: string;
  /** Text values for accepted_values, in UTF-8 byte order. */
  values?: string[];
  /** Exact plain decimals (no exponent) for range. */
  min?: string;
  max?: string;
  /** The observed evidence, in one sentence. Never a claim about unseen data. */
  reason: string;
  /** Suggested on by default; ranges and candidate keys are easy to switch off. */
  defaultOn: boolean;
  /** Short qualifier shown next to the rule, e.g. "candidate key". */
  label?: string;
}

export interface SkipNote {
  column: string;
  message: string;
}

export interface RuleColumn {
  name: string;
  kind: ColumnKind;
  type: string;
  profile: ColumnProfile;
  /** Every distinct non-NULL text value when there are at most MAX_ACCEPTED_VALUES; else null. */
  values: string[] | null;
}

export interface RuleFacts {
  rows: number;
  approximate: boolean;
  columns: RuleColumn[];
}

export interface InferOptions {
  /** accepted_values is suggested for text columns with 2 to this many distinct values. */
  maxAcceptedValues: number;
}

export interface EmitOptions {
  /** The dbt model, Soda dataset or GX suite base name. */
  name: string;
  dbtSyntax: DbtSyntax;
}

// ---------------------------------------------------------------------------
// Facts (engine)

/** Profiles every row with DAT-01, then reads the full value set of each low-cardinality text column. */
export async function collectRuleFacts(
  engine: QueryEngine,
  table: ImportedTable,
  signal?: AbortSignal,
): Promise<{ facts: RuleFacts; diagnostics: DataDiagnostic[] }> {
  const { output, diagnostics } = await profileTable(engine, table, signal);
  await ensureInput(engine, table, signal);
  const columns: RuleColumn[] = [];
  for (const c of table.columns) {
    const profile = Object.prototype.hasOwnProperty.call(output.columns, c.name) ? output.columns[c.name]! : null;
    if (!profile) continue;
    const kind = columnKind(c.type);
    let values: string[] | null = null;
    if (kind === 'text' && !output.approximate && profile.distinct !== null && profile.distinct <= MAX_ACCEPTED_VALUES) {
      const col = quoteIdent(c.name);
      const r = await engine.query(`SELECT DISTINCT ${col} AS v FROM ${INPUT_SQL} WHERE ${col} IS NOT NULL ORDER BY v`, {
        maxRows: MAX_ACCEPTED_VALUES + 1,
        timeoutMs: QUERY_TIMEOUT_MS,
        signal,
      });
      values = r.rows.map((row) => String(row.v));
    }
    columns.push({ name: c.name, kind, type: displayType(c.type), profile, values });
  }
  return { facts: { rows: output.rows, approximate: Boolean(output.approximate), columns }, diagnostics };
}

// ---------------------------------------------------------------------------
// Inference (pure)

const n = (x: number) => x.toLocaleString('en-US');
const plural = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`;
const NUMERIC: ReadonlySet<ColumnKind> = new Set(['integer', 'decimal', 'float']);

/** "1.5e-7" → "0.00000015"; "12.50" stays "12.50". Null for NaN, Infinity or non-numbers. */
export function plainDecimal(text: string): string | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([-+]?\d+))?$/.exec(text.trim());
  if (!m) return null;
  const [, sign, whole, fraction = '', exp] = m;
  if (exp === undefined) return `${sign}${whole}${fraction ? `.${fraction}` : ''}`;
  const e = Number(exp);
  if (Math.abs(e) > 400) return null;
  const digits = `${whole}${fraction}`;
  let point = whole!.length + e;
  let padded = digits;
  if (point <= 0) {
    padded = '0'.repeat(1 - point) + digits;
    point = 1;
  } else if (point > digits.length) {
    padded = digits + '0'.repeat(point - digits.length);
  }
  const int = padded.slice(0, point).replace(/^0+(?=\d)/, '');
  const frac = padded.slice(point).replace(/0+$/, '');
  const out = frac ? `${int}.${frac}` : int;
  return sign && /[1-9]/.test(out) ? `-${out}` : out;
}

/** Suggests rules from the profile. Deterministic: column order, then not_null, unique, accepted_values, range. */
export function inferRules(facts: RuleFacts, options: InferOptions): { rules: Rule[]; skipped: SkipNote[] } {
  const max = Math.min(MAX_ACCEPTED_VALUES, Math.max(MIN_ACCEPTED_VALUES, Math.floor(options.maxAcceptedValues)));
  const rules: Rule[] = [];
  const skipped: SkipNote[] = [];
  const { rows } = facts;
  if (rows === 0) return { rules, skipped: [{ column: '', message: 'The file has no records, so there is no evidence for any rule.' }] };

  facts.columns.forEach((c, i) => {
    const p = c.profile;
    const present = rows - p.missing;
    const id = (kind: RuleKind) => `${kind}:${i}`;

    if (p.missing === 0) {
      const empty = p.empty > 0 ? ` ${plural(p.empty, 'value is', 'values are')} empty text, which is not NULL.` : '';
      rules.push({ id: id('not_null'), kind: 'not_null', column: c.name, reason: `No NULL in any of the ${plural(rows, 'record')}.${empty}`, defaultOn: true });
    } else if (present === 0) {
      skipped.push({ column: c.name, message: `Every record is NULL, so no rule is suggested.` });
      return;
    }

    if (c.kind === 'nested') return;
    if (facts.approximate) {
      if (c.kind === 'text' || p.distinct !== null) {
        skipped.push({ column: c.name, message: 'Distinct counts are estimates above 100,000 records, so unique and accepted values are not suggested.' });
      }
    } else if (p.distinct !== null) {
      if (p.missing === 0 && rows >= 2 && p.distinct === rows) {
        rules.push({
          id: id('unique'),
          kind: 'unique',
          column: c.name,
          reason: `All ${plural(rows, 'record')} have a different value.`,
          defaultOn: true,
          label: 'candidate key',
        });
      }
      if (c.kind === 'text') {
        const d = p.distinct;
        if (d >= MIN_ACCEPTED_VALUES && d <= max && d < present && c.values && c.values.length === d) {
          if (c.values.every((v) => plainDecimal(v) !== null)) {
            skipped.push({ column: c.name, message: 'Every value is a number stored as text, so accepted values are not suggested.' });
          } else if (c.values.some((v) => v.includes("'"))) {
            skipped.push({ column: c.name, message: 'A value contains a single quote, which tools quote differently in SQL, so accepted values are not suggested.' });
          } else {
            rules.push({
              id: id('accepted_values'),
              kind: 'accepted_values',
              column: c.name,
              values: [...c.values],
              reason: `${plural(d, 'distinct value')} across ${plural(present, 'non-NULL record')}.`,
              defaultOn: true,
            });
          }
        } else if (d > max && d < present) {
          skipped.push({ column: c.name, message: `${plural(d, 'distinct value')}, more than the accepted-values limit of ${max}.` });
        }
      }
    }

    if (NUMERIC.has(c.kind) && p.min !== null && p.max !== null) {
      const lo = plainDecimal(p.min);
      const hi = plainDecimal(p.max);
      if (lo !== null && hi !== null) {
        rules.push({
          id: id('range'),
          kind: 'range',
          column: c.name,
          min: lo,
          max: hi,
          reason: `Observed values run from ${lo} to ${hi}. Real data may go beyond them.`,
          defaultOn: false,
          label: 'optional',
        });
      } else {
        skipped.push({ column: c.name, message: 'The minimum or maximum is not a finite number, so no range is suggested.' });
      }
    } else if (c.kind === 'temporal' && p.min !== null) {
      skipped.push({ column: c.name, message: 'Date and time ranges are outside this release: literal syntax differs by warehouse.' });
    }
  });
  return { rules, skipped };
}

// ---------------------------------------------------------------------------
// Escaping (pure)

/** YAML 1.1 and 1.2 words that a plain scalar would turn into a Boolean or null. */
const YAML_RESERVED = new Set(
  ['y', 'yes', 'n', 'no', 'true', 'false', 'on', 'off', 'null', '~'].flatMap((w) => [w, w.toUpperCase(), w[0]!.toUpperCase() + w.slice(1)]),
);

/**
 * A YAML scalar for a string: plain for a simple identifier that no YAML version reads as
 * anything else, otherwise double-quoted. JSON string escapes are valid YAML double-quoted
 * escapes; U+0085, U+2028 and U+2029 are escaped too, since YAML 1.1 treats them as line breaks.
 */
export function yamlString(value: string): string {
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value) && !YAML_RESERVED.has(value)) return value;
  return jsonString(value);
}

/**
 * A YAML scalar for a SodaCL check line such as `missing_count(id) = 0`: plain when YAML
 * would read it back unchanged as a string, otherwise double-quoted.
 */
export function yamlText(value: string): string {
  const plainSafe =
    /^[^\s\-?:,[\]{}#&*!|>'"%@`]/.test(value) &&
    !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) &&
    !/: |:$| #/.test(value) &&
    !/\s$/.test(value) &&
    !YAML_RESERVED.has(value) &&
    !/^[-+.\d]/.test(value);
  return plainSafe ? value : jsonString(value);
}

/**
 * A JSON string literal that is also a safe YAML double-quoted scalar. JSON.stringify escapes
 * C0 controls only; DEL and the C1 controls (U+007F–U+009F) are not printable in YAML, so they are
 * escaped too, as are U+2028 and U+2029, which YAML 1.1 treats as line breaks.
 */
export function jsonString(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/** A SQL identifier for SodaCL: bare when lowercase-simple, otherwise double-quoted with "" doubled. */
export function sodaIdent(name: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

/**
 * Splits a schema-qualified dataset name such as `analytics.orders` or `warehouse.analytics.orders`
 * at dots outside double quotes. Quoted parts lose their quotes. A name with an empty part (`a..b`,
 * `orders.`) is not split.
 */
export function splitQualifiedName(name: string): { prefix: string[]; table: string } {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < name.length; i++) {
    const ch = name[i]!;
    if (ch === '"') {
      if (quoted && name[i + 1] === '"') {
        current += '"';
        i++;
      } else quoted = !quoted;
    } else if (ch === '.' && !quoted) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  if (quoted || parts.length < 2 || parts.some((p) => p.trim() === '')) return { prefix: [], table: name };
  return { prefix: parts.slice(0, -1), table: parts[parts.length - 1]! };
}

/** True when a dbt column name needs `quote: true` to keep its exact spelling. */
export function needsDbtQuote(name: string): boolean {
  return !/^[a-z_][a-z0-9_]*$/.test(name);
}

/** A name the user typed, and the file it was typed for. Shared with Schema to DDL. */
export type { CustomName };

/**
 * The model, dataset or suite name for a file: the one typed for it, else the table name Schema to
 * DDL starts with, so both tools name the same table (#134). It is tied to the file's name, not to
 * the import: a new delimiter or column type imports the same file again and must keep it. Both
 * tools use one rule for this (`tableNameFor`, #147).
 */
export function ruleName(fileName: string, custom?: CustomName): string {
  return tableNameFor(fileName, custom);
}

/** Names that cannot be used for the model, dataset or suite. */
export function nameProblem(name: string): string | null {
  if (name.trim() === '') return 'Enter a model or table name.';
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) return 'The name cannot contain control characters or line separators.';
  return null;
}

// ---------------------------------------------------------------------------
// Emitters (pure)

const byColumn = (rules: readonly Rule[]) => {
  const out = new Map<string, Rule[]>();
  for (const r of rules) {
    const list = out.get(r.column) ?? [];
    list.push(r);
    out.set(r.column, list);
  }
  return out;
};

const HEADER = 'Draft rules from a local profile. They describe only the inspected file; review each before use.';

function emitDbt(rules: readonly Rule[], options: EmitOptions): string {
  const key = options.dbtSyntax === 'tests' ? 'tests' : 'data_tests';
  const nested = options.dbtSyntax === 'arguments';
  const lines = [`# ${HEADER}`];
  if (rules.some((r) => r.kind === 'range')) lines.push('# dbt_utils.accepted_range needs the dbt-utils package in packages.yml.');
  lines.push('version: 2', '', 'models:', `  - name: ${yamlString(options.name)}`, '    columns:');
  for (const [column, list] of byColumn(rules)) {
    lines.push(`      - name: ${yamlString(column)}`);
    if (needsDbtQuote(column)) lines.push('        quote: true');
    lines.push(`        ${key}:`);
    for (const r of list) {
      const args: string[] = [];
      let test: string = r.kind;
      if (r.kind === 'accepted_values') args.push(`values: [${r.values!.map(yamlString).join(', ')}]`);
      if (r.kind === 'range') {
        test = 'dbt_utils.accepted_range';
        args.push(`min_value: ${r.min}`, `max_value: ${r.max}`);
      }
      if (args.length === 0) {
        lines.push(`          - ${test}`);
      } else if (nested) {
        lines.push(`          - ${test}:`, '              arguments:', ...args.map((a) => `                ${a}`));
      } else {
        lines.push(`          - ${test}:`, ...args.map((a) => `              ${a}`));
      }
    }
  }
  if (rules.length === 0) lines.push('      []');
  return `${lines.join('\n')}\n`;
}

function emitSoda(rules: readonly Rule[], options: EmitOptions): string {
  // Soda Core prefixes the dataset after `checks for` with the data source's own schema, so a
  // schema-qualified name becomes the bare table plus a note to set that schema (spec.md).
  const { prefix, table } = splitQualifiedName(options.name);
  const lines = [`# ${HEADER}`];
  if (prefix.length) {
    const schema = prefix[prefix.length - 1]!;
    const db = prefix.length > 1 ? `, database ${prefix.slice(0, -1).join('.')}` : '';
    lines.push(`# SodaCL names the table only: point the data source at schema ${schema}${db} (schema: in its configuration).`.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' '));
  }
  lines.push(`${yamlText(`checks for ${sodaIdent(table)}`)}:`);
  for (const r of rules) {
    const col = sodaIdent(r.column);
    switch (r.kind) {
      case 'not_null':
        lines.push(`  - ${yamlText(`missing_count(${col}) = 0`)}`);
        break;
      case 'unique':
        lines.push(`  - ${yamlText(`duplicate_count(${col}) = 0`)}`);
        break;
      case 'accepted_values':
        lines.push(`  - ${yamlText(`invalid_count(${col}) = 0`)}:`, `      valid values: [${r.values!.map(jsonString).join(', ')}]`);
        break;
      case 'range':
        lines.push(`  - ${yamlText(`min(${col}) >= ${r.min}`)}`, `  - ${yamlText(`max(${col}) <= ${r.max}`)}`);
        break;
    }
  }
  if (rules.length === 0) lines.push('  []');
  return `${lines.join('\n')}\n`;
}

/** A JSON value whose numbers may be exact decimal text, so big integers keep every digit. */
type Json = string | { raw: string } | null | Json[] | { [key: string]: Json };

function isRaw(value: Json): value is { raw: string } {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 1 && typeof (value as { raw?: unknown }).raw === 'string';
}

function jsonText(value: Json, indent = ''): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return jsonString(value);
  if (isRaw(value)) return value.raw;
  const inner = `${indent}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.every((v) => typeof v === 'string' || isRaw(v))) return `[${value.map((v) => jsonText(v)).join(', ')}]`;
    return `[\n${value.map((v) => inner + jsonText(v, inner)).join(',\n')}\n${indent}]`;
  }
  const entries = Object.keys(value);
  if (entries.length === 0) return '{}';
  return `{\n${entries.map((k) => `${inner}${jsonString(k)}: ${jsonText(value[k]!, inner)}`).join(',\n')}\n${indent}}`;
}

function emitGx(rules: readonly Rule[], options: EmitOptions): string {
  const expectations: Json[] = rules.map((r) => {
    const kwargs: Record<string, Json> = { column: r.column };
    let type = '';
    switch (r.kind) {
      case 'not_null':
        type = 'expect_column_values_to_not_be_null';
        break;
      case 'unique':
        type = 'expect_column_values_to_be_unique';
        break;
      case 'accepted_values':
        type = 'expect_column_values_to_be_in_set';
        kwargs.value_set = r.values!;
        break;
      case 'range':
        type = 'expect_column_values_to_be_between';
        kwargs.min_value = { raw: r.min! };
        kwargs.max_value = { raw: r.max! };
        break;
    }
    return { type, kwargs, meta: { reason: r.reason } };
  });
  const suite: Json = {
    name: `${options.name}_suite`,
    expectations,
    suite_parameters: {},
    meta: { notes: HEADER },
  };
  return `${jsonText(suite)}\n`;
}

/** Renders the chosen rules, in the order given, as one file in the target format. */
export function emitRules(format: Format, rules: readonly Rule[], options: EmitOptions): string {
  switch (format) {
    case 'dbt':
      return emitDbt(rules, options);
    case 'sodacl':
      return emitSoda(rules, options);
    case 'great_expectations':
      return emitGx(rules, options);
  }
}

export const FILE_NAMES: Record<Format, (name: string) => string> = {
  dbt: () => 'schema.yml',
  sodacl: () => 'checks.yml',
  great_expectations: (name) => `${name}_suite.json`,
};
