/**
 * SQL-07 · Source schema to DDL (spec.md). One editable CREATE TABLE for the relation "input"
 * that DAT-03 imported, for Snowflake, Databricks Delta, Teradata or PostgreSQL.
 *
 * `generateDdl` is pure: the schema plus a few facts measured over every record (text widths for
 * Teradata, the HUGEINT range) decide the statement. `collectFacts` measures them with one query.
 */
import type { QueryEngine } from '@dataopskit/core';
import { ensureInput, INPUT_RELATION, INPUT_SQL, type Column, type DataDiagnostic, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { decimalParams, displayType, quoteIdent, type TypeNode } from '@dataopskit/tool-dat-03/types';
import { restrictedWords } from './keywords.ts';

export const TARGETS = ['snowflake', 'delta', 'teradata', 'postgres'] as const;
export type Target = (typeof TARGETS)[number];

export const TARGET_NAMES: Record<Target, string> = {
  snowflake: 'Snowflake',
  delta: 'Databricks Delta',
  teradata: 'Teradata',
  postgres: 'PostgreSQL',
};

/** The proposed Teradata text width (spec.md note 2): an editable starting point. */
export const TERADATA_TEXT_WIDTH = 256;
const TERADATA_TEXT = `VARCHAR(${TERADATA_TEXT_WIDTH}) CHARACTER SET UNICODE`;

/** A full-column check that a HUGEINT column fits in 38 digits. */
const MAX_38 = '99999999999999999999999999999999999999';

/** Measured over every record of "input". Absent for a column means "not measured". */
export interface ColumnFacts {
  /** Longest value in UTF-16 code units (Teradata UNICODE): text as is, nested values as JSON text. */
  maxTextUnits?: number | null;
  /** For HUGEINT: true when every value fits in 38 digits (an all-NULL column fits). */
  fits38Digits?: boolean;
}

export interface TableFacts {
  columns: ColumnFacts[];
}

export interface DdlSource {
  columns: readonly Column[];
  /** Import diagnostics from DAT-03, propagated first. */
  diagnostics: readonly DataDiagnostic[];
}

export interface DdlResult {
  sql: string | null;
  diagnostics: DataDiagnostic[];
}

// ---------------------------------------------------------------------------
// Identifiers

interface IdentifierRule {
  quote: (name: string) => string;
  /** Returns why the name can't be used, or null. */
  problem: (name: string) => string | null;
}

const NUL = '\u0000';
const DELTA_FORBIDDEN = /[ ,;{}()\n\t=]/;
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
const chars = (s: string) => [...s].length;

const IDENTIFIERS: Record<Target, IdentifierRule> = {
  // Snowflake: quoted identifiers allow any character; up to 255 characters.
  // https://docs.snowflake.com/en/sql-reference/identifiers-syntax
  snowflake: {
    quote: quoteIdent,
    problem: (n) => (n.includes(NUL) ? 'contains a NUL character' : chars(n) > 255 ? 'is longer than 255 characters' : null),
  },
  // Delta without column mapping rejects these characters in column names, nested fields included.
  // https://docs.databricks.com/aws/en/delta/column-mapping
  // The 255-character limit is unverified for every Databricks runtime.
  delta: {
    quote: (n) => `\`${n.replaceAll('`', '``')}\``,
    problem: (n) =>
      n.includes(NUL)
        ? 'contains a NUL character'
        : DELTA_FORBIDDEN.test(n)
          ? 'contains a space or one of , ; { } ( ) = newline tab, which Delta rejects without column mapping'
          : chars(n) > 255
            ? 'is longer than 255 characters'
            : null,
  },
  // Teradata: object names up to 128 characters (Teradata 14.10 and later). Unverified here:
  // check it against your release and its name validation settings.
  teradata: {
    quote: quoteIdent,
    problem: (n) => (n.includes(NUL) ? 'contains a NUL character' : chars(n) > 128 ? 'is longer than 128 characters' : null),
  },
  // PostgreSQL truncates identifiers to NAMEDATALEN − 1 = 63 bytes; checked in UTF-8, the usual
  // database encoding. Truncation could rename or merge columns, so longer names are refused.
  // https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-IDENTIFIERS
  postgres: {
    quote: quoteIdent,
    problem: (n) => (n.includes(NUL) ? 'contains a NUL character' : utf8Bytes(n) > 63 ? 'is longer than 63 bytes in UTF-8' : null),
  },
};

export interface DdlNaming {
  tableName?: string | undefined;
  unquotedIdentifiers?: boolean | undefined;
}

export function defaultTableName(fileName: string): string {
  const basename = fileName.split(/[/\\]/).at(-1) ?? '';
  const stem = basename.replace(/\.[^.]+$/, '');
  const cleaned = stem.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned) return INPUT_RELATION;
  return (/^\d/.test(cleaned) ? '_' + cleaned : cleaned).slice(0, 63);
}

/** A table name the user typed, and the file name it was typed for. */
export interface CustomName {
  fileName: string;
  name: string;
}

/**
 * The table name for a file: the one typed for it, else `defaultTableName`. A typed name belongs to
 * the file's name, not to one import: a new delimiter or column type imports the same file again and
 * keeps it, and a file with another name starts from its own default (#147). The Data Quality Rule
 * Generator names its models the same way (`ruleName`, #134).
 */
export function tableNameFor(fileName: string, custom?: CustomName): string {
  return custom?.fileName === fileName ? custom.name : defaultTableName(fileName);
}

export const defaultsToUnquoted = (target: Target): boolean => target === 'snowflake' || target === 'teradata';

/**
 * What the DDL editor holds: its text, the generated DDL it started from, and the target and file
 * name that DDL was for. `text !== base` means the user edited it.
 */
export interface DdlDraft {
  text: string;
  base: string;
  target: Target;
  fileName: string;
}

export const isEditedDdl = (draft: DdlDraft): boolean => draft.text !== draft.base;

/** A fresh editor holding the generated DDL. */
export const freshDdlDraft = (generated: string, target: Target, fileName: string): DdlDraft => ({
  text: generated,
  base: generated,
  target,
  fileName,
});

/**
 * The editor after the generated DDL changes (#5). An unedited editor follows it. Hand edits are
 * kept while the same file is open, through a settings change (target, table name, quoting) and
 * through a new delimiter or column type, which imports the same file again (#147). So nothing
 * overwrites them silently; `ddlEditsKept` then says so. A file with another name starts afresh:
 * edits made for another file's columns don't carry over.
 */
export function nextDdlDraft(draft: DdlDraft | null, generated: string, target: Target, fileName: string): DdlDraft {
  if (draft && draft.fileName === fileName && isEditedDdl(draft)) return draft;
  return freshDdlDraft(generated, target, fileName);
}

/** The warning shown while the editor keeps edits made before the generated DDL changed, or null. */
export function ddlEditsKept(draft: DdlDraft | null, generated: string, target: Target): DataDiagnostic | null {
  if (!draft || !isEditedDdl(draft) || draft.base === generated) return null;
  const same = draft.target === target;
  return {
    level: 'warning',
    code: 'DDL_EDITS_KEPT',
    message:
      `The settings or the columns changed, so the generated ${TARGET_NAMES[target]} DDL changed too. The editor still ` +
      `holds your edits to the ${same ? 'earlier' : TARGET_NAMES[draft.target]} DDL. Select Replace with ` +
      'the new DDL to discard your edits and use it.',
  };
}

const REGULAR: Record<Target, RegExp> = {
  snowflake: /^[A-Za-z_][A-Za-z0-9_$]*$/,
  delta: /^[A-Za-z_][A-Za-z0-9_]*$/,
  teradata: /^[A-Za-z_][A-Za-z0-9_]*$/,
  postgres: /^[a-z_][a-z0-9_$]*$/,
};

// Snowflake documents column-name restrictions that may apply even with quotes.
// https://docs.snowflake.com/en/sql-reference/reserved-keywords
const SNOWFLAKE_RESTRICTED_COLUMNS = new Set([
  'CONSTRAINT', 'CURRENT_DATE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'LOCALTIME', 'LOCALTIMESTAMP',
]);

const DELTA_TABLE_FORBIDDEN = /[ .\/\x00-\x1f\x7f]/;

function tableNameProblem(name: string, target: Target): string | null {
  if (!name.trim()) return 'must contain at least one non-space character';
  if (target === 'delta' && DELTA_TABLE_FORBIDDEN.test(name)) {
    return 'contains a period, space, slash or control character, which Unity Catalog rejects';
  }
  if (target === 'delta') return chars(name) > 255 ? 'is longer than 255 characters' : null;
  return IDENTIFIERS[target].problem(name);
}

function identifier(name: string, target: Target, unquoted: boolean): string {
  const mixedSnowflakeCase = target === 'snowflake' && /[a-z]/.test(name) && /[A-Z]/.test(name);
  if (unquoted && !mixedSnowflakeCase && REGULAR[target].test(name) && !restrictedWords[target].has(name.toUpperCase())) {
    return name;
  }
  return IDENTIFIERS[target].quote(name);
}

function nameCounts(names: readonly string[], key: (name: string) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const name of names) {
    const folded = key(name);
    counts.set(folded, (counts.get(folded) ?? 0) + 1);
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Types

type Mapped = { ok: true; sql: string } | { ok: false; diagnostic: DataDiagnostic };

const error = (code: string, message: string): DataDiagnostic => ({ level: 'error', code, message });
const warning = (code: string, message: string): DataDiagnostic => ({ level: 'warning', code, message });

/**
 * Scalars beyond the spec table's Phase 1 mapping are explicit, so every target says the same
 * thing about them. Types not listed here are TYPE_UNSUPPORTED.
 */
const SCALARS: Record<string, Record<Target, string | null>> = {
  BIGINT: { snowflake: 'NUMBER(19,0)', delta: 'BIGINT', teradata: 'BIGINT', postgres: 'BIGINT' },
  INTEGER: { snowflake: 'NUMBER(10,0)', delta: 'INT', teradata: 'INTEGER', postgres: 'INTEGER' },
  SMALLINT: { snowflake: 'NUMBER(5,0)', delta: 'SMALLINT', teradata: 'SMALLINT', postgres: 'SMALLINT' },
  TINYINT: { snowflake: 'NUMBER(3,0)', delta: 'TINYINT', teradata: 'BYTEINT', postgres: 'SMALLINT' },
  DOUBLE: { snowflake: 'FLOAT', delta: 'DOUBLE', teradata: 'FLOAT', postgres: 'DOUBLE PRECISION' },
  FLOAT: { snowflake: 'FLOAT', delta: 'FLOAT', teradata: 'FLOAT', postgres: 'REAL' },
  BOOLEAN: { snowflake: 'BOOLEAN', delta: 'BOOLEAN', teradata: null, postgres: 'BOOLEAN' },
  VARCHAR: { snowflake: 'VARCHAR', delta: 'STRING', teradata: TERADATA_TEXT, postgres: 'TEXT' },
  DATE: { snowflake: 'DATE', delta: 'DATE', teradata: 'DATE', postgres: 'DATE' },
  // TIMESTAMP_S and TIMESTAMP_MS are coarser than microseconds, so they widen without loss.
  TIMESTAMP: {
    snowflake: 'TIMESTAMP_NTZ(6)',
    delta: 'TIMESTAMP_NTZ',
    teradata: 'TIMESTAMP(6)',
    postgres: 'TIMESTAMP(6) WITHOUT TIME ZONE',
  },
  TIMESTAMPTZ: {
    snowflake: 'TIMESTAMP_TZ(6)',
    delta: 'TIMESTAMP',
    teradata: 'TIMESTAMP(6) WITH TIME ZONE',
    postgres: 'TIMESTAMP(6) WITH TIME ZONE',
  },
};
SCALARS.TIMESTAMP_S = SCALARS.TIMESTAMP!;
SCALARS.TIMESTAMP_MS = SCALARS.TIMESTAMP!;

const DECIMAL_MAX: Record<Target, number> = { snowflake: 38, delta: 38, teradata: 38, postgres: 1000 };

function mapScalar(name: string, column: string, target: Target, facts: ColumnFacts | undefined, nested: boolean): Mapped {
  const where = nested ? `A field of "${column}"` : `"${column}"`;
  if (name === 'TIMESTAMP_NS') {
    return { ok: false, diagnostic: error('PRECISION_LOSS', `${where} has nanosecond timestamps; ${TARGET_NAMES[target]} keeps microseconds. Convert it explicitly first.`) };
  }
  if (name === 'HUGEINT') {
    if (target === 'postgres') return { ok: true, sql: 'NUMERIC(39,0)' };
    if (nested || facts?.fits38Digits !== true) {
      return {
        ok: false,
        diagnostic: error('PRECISION_LOSS', `${where} is a 128-bit integer that may need 39 digits; ${TARGET_NAMES[target]} allows 38.`),
      };
    }
    return { ok: true, sql: target === 'snowflake' ? 'NUMBER(38,0)' : 'DECIMAL(38,0)' };
  }
  const decimal = decimalParams({ kind: 'scalar', name });
  if (decimal) {
    if (decimal.precision > DECIMAL_MAX[target]) {
      return {
        ok: false,
        diagnostic: error('PRECISION_LOSS', `${where} is DECIMAL(${decimal.precision},${decimal.scale}); ${TARGET_NAMES[target]} allows ${DECIMAL_MAX[target]} digits.`),
      };
    }
    const p = `(${decimal.precision},${decimal.scale})`;
    return { ok: true, sql: target === 'snowflake' ? `NUMBER${p}` : target === 'postgres' ? `NUMERIC${p}` : `DECIMAL${p}` };
  }
  const mapped = SCALARS[name]?.[target];
  if (!mapped && name === 'BOOLEAN' && target === 'teradata') {
    // CSV true/false columns are BOOLEAN since #55; the Preview can set one back to VARCHAR.
    return {
      ok: false,
      diagnostic: error(
        'TYPE_UNSUPPORTED',
        `${where} is BOOLEAN, and Teradata has no BOOLEAN type. Change its type in the Preview tab (CSV), or write the DDL by hand (BYTEINT holding 0 or 1 is common).`,
      ),
    };
  }
  if (!mapped) {
    return { ok: false, diagnostic: error('TYPE_UNSUPPORTED', `${where} has type ${name}, which has no ${TARGET_NAMES[target]} mapping yet.`) };
  }
  return { ok: true, sql: mapped };
}

/** Delta keeps nested types: ARRAY<…>, STRUCT<`f`: …>, MAP<…, …>. */
function deltaType(type: TypeNode, column: string, facts: ColumnFacts | undefined, nested: boolean, unquoted: boolean): Mapped {
  switch (type.kind) {
    case 'scalar':
      return mapScalar(type.name, column, 'delta', facts, nested);
    case 'list':
    case 'array': {
      const inner = deltaType(type.element, column, facts, true, unquoted);
      return inner.ok ? { ok: true, sql: `ARRAY<${inner.sql}>` } : inner;
    }
    case 'map': {
      const key = deltaType(type.key, column, facts, true, unquoted);
      if (!key.ok) return key;
      const value = deltaType(type.value, column, facts, true, unquoted);
      return value.ok ? { ok: true, sql: `MAP<${key.sql}, ${value.sql}>` } : value;
    }
    case 'struct': {
      const parts: string[] = [];
      const counts = nameCounts(type.fields.map((field) => field.name), (name) => name.toLowerCase());
      for (const field of type.fields) {
        if ((counts.get(field.name.toLowerCase()) ?? 0) > 1) {
          return { ok: false, diagnostic: error('IDENTIFIER_COLLISION', `The field "${field.name}" in "${column}" has a case-insensitive name collision in Databricks Delta.`) };
        }
        const problem = IDENTIFIERS.delta.problem(field.name);
        if (problem) {
          return { ok: false, diagnostic: error('IDENTIFIER_UNSUPPORTED', `The field "${field.name}" in "${column}" ${problem}.`) };
        }
        const inner = deltaType(field.type, column, facts, true, unquoted);
        if (!inner.ok) return inner;
        parts.push(`${identifier(field.name, 'delta', unquoted)}: ${inner.sql}`);
      }
      return { ok: true, sql: `STRUCT<${parts.join(', ')}>` };
    }
  }
}

/** Snowflake VARIANT, PostgreSQL JSONB and Teradata JSON text hold any nesting of these. */
function serializable(type: TypeNode, column: string, target: Target): DataDiagnostic | null {
  switch (type.kind) {
    case 'scalar':
      return type.name === 'TIMESTAMP_NS'
        ? error('PRECISION_LOSS', `A field of "${column}" has nanosecond timestamps; ${TARGET_NAMES[target]} keeps microseconds.`)
        : null;
    case 'list':
    case 'array':
      return serializable(type.element, column, target);
    case 'map':
      return serializable(type.key, column, target) ?? serializable(type.value, column, target);
    case 'struct':
      for (const f of type.fields) {
        const d = serializable(f.type, column, target);
        if (d) return d;
      }
      return null;
  }
}

function columnType(column: Column, target: Target, facts: ColumnFacts | undefined, unquoted: boolean): Mapped {
  if (target === 'delta') return deltaType(column.type, column.name, facts, false, unquoted);
  if (column.type.kind === 'scalar') return mapScalar(column.type.name, column.name, target, facts, false);
  const problem = serializable(column.type, column.name, target);
  if (problem) return { ok: false, diagnostic: problem };
  return { ok: true, sql: target === 'snowflake' ? 'VARIANT' : target === 'postgres' ? 'JSONB' : TERADATA_TEXT };
}

const listNames = (names: string[]) => {
  const shown = names.slice(0, 5).map((n) => `"${n}"`);
  return names.length > 5 ? `${shown.join(', ')} and ${names.length - 5} more` : shown.join(', ');
};

/** Generates the CREATE TABLE for one target. Pure. */
export function generateDdl(source: DdlSource, target: Target, facts: TableFacts, naming: DdlNaming = {}): DdlResult {
  const errors: DataDiagnostic[] = [];
  const lines: string[] = [];
  const rule = IDENTIFIERS[target];
  const unquoted = naming.unquotedIdentifiers ?? defaultsToUnquoted(target);
  const tableName = naming.tableName ?? INPUT_RELATION;
  const problem = tableNameProblem(tableName, target);
  if (problem) errors.push(error('IDENTIFIER_UNSUPPORTED', `The table name ${problem}.`));
  const table = identifier(tableName, target, unquoted);
  const names = source.columns.map((column) => column.name);
  const exact = nameCounts(names, (name) => name);
  const normalize = (name: string) => target === 'teradata'
    ? name.toUpperCase().normalize('NFC')
    : target === 'delta' ? name.toLowerCase() : name.toUpperCase();
  const folded = nameCounts(names, normalize);
  const quotedSnowflake: string[] = [];
  const noteQuoted = (name: string, sql: string) => {
    if (target === 'snowflake' && sql !== name && !/^[A-Z_][A-Z0-9_$]*$/.test(name)) {
      quotedSnowflake.push(name);
    }
  };
  noteQuoted(tableName, table);
  let textColumns = 0;
  let nestedColumns = 0;
  const tooWide: string[] = [];

  source.columns.forEach((column, i) => {
    const name = column.name;
    const problem = name.length === 0 ? 'is empty' : rule.problem(name);
    const foldedCount = folded.get(normalize(name)) ?? 0;
    if (problem) {
      errors.push(error('IDENTIFIER_UNSUPPORTED', `The column name "${column.name}" ${problem}.`));
      return;
    }
    if ((exact.get(name) ?? 0) > 1 || (foldedCount > 1 && (target === 'teradata' || target === 'delta'))) {
      errors.push(error('IDENTIFIER_COLLISION', `The column name "${name}" collides with another name in ${TARGET_NAMES[target]}.`));
      return;
    }
    const f = facts.columns[i];
    const mapped = columnType(column, target, f, unquoted);
    if (!mapped.ok) {
      errors.push(mapped.diagnostic);
      return;
    }
    if (mapped.sql === TERADATA_TEXT) {
      textColumns += 1;
      if (column.type.kind !== 'scalar') nestedColumns += 1;
      if ((f?.maxTextUnits ?? 0) > TERADATA_TEXT_WIDTH) tooWide.push(column.name);
    }
    // NOT NULL only from a field the source schema declares required (Parquet REQUIRED).
    const columnName = identifier(name, target, unquoted && !(target === 'snowflake' && foldedCount > 1));
    noteQuoted(name, columnName);
    lines.push(`  ${columnName} ${mapped.sql}${column.required ? ' NOT NULL' : ''}`);
  });

  if (tooWide.length > 0) {
    errors.push(
      error(
        'TEXT_TOO_WIDE',
        `${listNames(tooWide)} ${tooWide.length === 1 ? 'has' : 'have'} values longer than ${TERADATA_TEXT_WIDTH} characters, so VARCHAR(${TERADATA_TEXT_WIDTH}) would cut them. Choose a wider type, such as a larger VARCHAR or CLOB, and edit the DDL.`,
      ),
    );
  }

  const diagnostics: DataDiagnostic[] = [...source.diagnostics];
  if (errors.length > 0) return { sql: null, diagnostics: [...diagnostics, ...errors] };

  let sql: string;
  if (target === 'delta') sql = `CREATE TABLE ${table} (\n${lines.join(',\n')}\n) USING DELTA;`;
  else if (target === 'teradata') sql = `CREATE MULTISET TABLE ${table} (\n${lines.join(',\n')}\n) NO PRIMARY INDEX;`;
  else sql = `CREATE TABLE ${table} (\n${lines.join(',\n')}\n);`;

  if (quotedSnowflake.length > 0) {
    diagnostics.push({
      level: 'info',
      code: 'QUOTED_CASE',
      message: `Snowflake folds unquoted names to uppercase, so ${listNames(quotedSnowflake)} must be written in double quotes, exactly as shown, in later queries.`,
    });
  }
  if (target === 'snowflake') {
    const restricted = names.filter((name) => SNOWFLAKE_RESTRICTED_COLUMNS.has(name.toUpperCase()));
    if (restricted.length > 0) {
      diagnostics.push(warning('REVIEW_COLUMN_NAMES', `Snowflake can reject ${listNames(restricted)} even in double quotes. Review and rename these columns before running the DDL.`));
    }
  }
  if (target === 'teradata' && textColumns > 0) {
    diagnostics.push(
      warning(
        'CHECK_TEXT_WIDTH',
        `Text columns use VARCHAR(${TERADATA_TEXT_WIDTH}) CHARACTER SET UNICODE as a starting point. Every value in this file fits; check the width against the data you will load.`,
      ),
    );
  }
  if (target === 'teradata' && nestedColumns > 0) {
    diagnostics.push(
      warning('SERIALIZE_JSON', 'Nested columns become JSON text in Teradata. Serialize them to JSON when you load the data; every value here fits the width as JSON.'),
    );
  }
  return { sql, diagnostics };
}

// ---------------------------------------------------------------------------
// Facts over every record

/** UTF-16 code units: code points plus one for each character outside the Basic Multilingual Plane. */
const utf16Length = (expr: string) => `length(${expr}) + length(regexp_replace(${expr}, '[^\\x{10000}-\\x{10FFFF}]', '', 'g'))`;

/** Measures what generateDdl needs to know about the data, in one query. */
export async function collectFacts(
  engine: QueryEngine,
  source: ImportedTable,
  signal?: AbortSignal,
): Promise<TableFacts> {
  await ensureInput(engine, source, signal);
  const select: string[] = [];
  source.columns.forEach((c, i) => {
    const col = quoteIdent(c.name);
    if (c.type.kind === 'scalar' && c.type.name === 'VARCHAR') select.push(`max(${utf16Length(col)}) AS w${i}`);
    else if (c.type.kind !== 'scalar') select.push(`max(${utf16Length(`to_json(${col})::VARCHAR`)}) AS w${i}`);
    else if (c.type.name === 'HUGEINT') select.push(`coalesce(bool_and(${col} BETWEEN -${MAX_38}::HUGEINT AND ${MAX_38}::HUGEINT), true) AS h${i}`);
  });
  const facts: TableFacts = { columns: source.columns.map(() => ({})) };
  if (select.length === 0) return facts;
  const result = await engine.query(`SELECT ${select.join(', ')} FROM ${INPUT_SQL}`, { maxRows: 1, timeoutMs: 120_000, signal });
  const row = result.rows[0] ?? {};
  source.columns.forEach((_, i) => {
    const f = facts.columns[i]!;
    if (`w${i}` in row) f.maxTextUnits = row[`w${i}`] == null ? null : Number(row[`w${i}`]);
    if (`h${i}` in row) f.fits38Digits = row[`h${i}`] === true;
  });
  return facts;
}

/** For the UI: the source type of each column, as Data Studio shows it. */
export const sourceType = (c: Column) => displayType(c.type);
