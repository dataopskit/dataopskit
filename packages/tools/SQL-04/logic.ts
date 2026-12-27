/**
 * SQL-04 · Local SQL Studio (spec.md). Runs one explicitly submitted, read-only SELECT against
 * the relation "input" in the locked engine (D-016).
 *
 * The statement policy is checked with the engine's own parser before anything runs:
 * json_serialize_sql (pinned JSON extension) serializes SELECT statements only, so a write, a
 * COPY, LOAD, ATTACH, SET, PRAGMA, CALL or EXPLAIN fails closed, a parse error is reported as
 * written, and more than one statement is refused before any of them runs. Semicolons inside
 * strings, quoted names and comments stay data, because the parser decides the boundaries.
 * The engine's lockdown (no network, no files outside /user/, locked configuration) still applies
 * underneath. On top of it, the parsed statement is walked for functions that read or list files,
 * run SQL from a string or change the engine's state, and for file paths used as tables, because
 * DuckDB's allowed_directories check can be stepped around with /user/./../ (issue #145).
 */
import type { QueryEngine } from '@dataopskit/core';
import { rowArrays, type DataDiagnostic, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { sqlString } from '@dataopskit/tool-dat-03/types';
import { ensureTables } from './tables.ts';
import {
  cappedSelect,
  EXPORT_ROW_CAP,
  exportChecked,
  exportDiagnostic,
  trimStatementEnd,
  type ExportEngine,
  type ExportFormat,
  type ExportOutcome,
} from '@dataopskit/tool-dat-03/export';

/** Rows kept per Run. One more is read to detect truncation. */
export const MAX_ROWS = 1000;
/**
 * The most values the result table draws (RESULT_CELLS / columns rows, at least one). Measured on a
 * laptop in Chrome: 1,000 rows of 25 columns drew in under 0.2 s, and later theme changes took 50 ms.
 * Of 100 columns, 0.7 s and 0.19 s; of 600 columns, the page stopped for 5.8 s and every theme change
 * took over 1 s. So up to 25 columns keep all 1,000 rows, and a wider result shows fewer. The chart
 * and downloads still use every row.
 */
export const RESULT_CELLS = 25_000;
/** The deadline per Run, enforced from outside the engine's worker. */
export const TIME_LIMIT_MS = 30_000;
/** Queries longer than this are refused before parsing. */
export const MAX_SQL_CHARS = 100_000;

/** The query's length after an edit that replaces `replaced` characters with `inserted` ones. */
export const editedLength = (current: number, replaced: number, inserted: number): number =>
  Math.max(0, current - replaced) + inserted;

/**
 * What the page says when an edit, usually a paste, would make the query longer than the editor
 * holds (#5). The editor refuses the whole edit rather than cut it short, so nothing is half pasted.
 */
export function sqlTooLongNote(length: number): string {
  const n = (v: number) => v.toLocaleString('en-US');
  return `That paste would make the query ${n(length)} characters long. The editor holds up to ${n(MAX_SQL_CHARS)}, so nothing was pasted. Shorten it, or split the work into smaller queries.`;
}
/** What the editor holds before the user types. */
export const DEFAULT_QUERY = 'SELECT * FROM "input" LIMIT 100';

export interface QueryOutput {
  /** Column name and DuckDB type, as the engine's binder reports it (e.g. sum(BIGINT) → HUGEINT). */
  schema: Array<[string, string]>;
  rows: unknown[][];
}

export type RunOutcome = { ok: true; output: QueryOutput; diagnostics: DataDiagnostic[] } | { ok: false; diagnostics: DataDiagnostic[] };

const error = (code: string, message: string): DataDiagnostic => ({ level: 'error', code, message });

const firstLine = (text: string) => text.split('\n')[0]!.trim();

/** "Parser Error: syntax error at or near …" → the readable part, without the engine's prefix. */
function engineMessage(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  return firstLine(message.replace(/^(?:EngineError: )?/, ''));
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/**
 * The part of DuckDB's message after its first line that helps fix the query (#130): the closest
 * columns or function, and the line number when the query has several. The engine keeps the full
 * message as the error's cause.
 */
function errorHints(e: unknown, sql: string, tables: readonly string[]): string[] {
  const cause = (e as { cause?: unknown }).cause;
  const [first = '', ...rest] = (cause instanceof Error ? cause.message : '').split('\n').map((l) => l.trim());
  const at = rest.findIndex((l) => /^LINE \d+:/.test(l));
  const body = at < 0 ? rest : rest.slice(0, at);
  const hints: string[] = [];
  if (/^Catalog Error: Table with name .* does not exist/.test(first)) {
    // DuckDB's own suggestion here is often one of its internal tables.
    if (tables.length === 0) {
      hints.push('No file is open yet. Open a file or load sample data above to query it as "input".');
    } else {
      hints.push(`${tables.length > 1 ? 'Your files are' : 'Your file is'} ${tables.map((t) => `"${t}"`).join(', ')}.`);
    }
  } else {
    const missing = /^Binder Error: Referenced column "([^"']+)" not found/.exec(first)?.[1];
    if (missing && sql.includes(`"${missing}"`)) hints.push(`If "${missing}" is text, not a column, use single quotes: '${missing}'.`);
    for (const line of body) {
      const columns = /^Candidate bindings:[\s:]*(\S.*)$/.exec(line)?.[1];
      if (columns) hints.push(`Closest columns: ${sentence(columns)}`);
      else if (/^(?:Did you mean|Either add it) /.test(line)) hints.push(sentence(line));
    }
  }
  const line = at < 0 ? undefined : /^LINE (\d+):/.exec(rest[at]!)?.[1];
  if (line && sql.trim().includes('\n')) hints.push(`See line ${line} of the query.`);
  return hints;
}

/** " See line 2 of the query." for a syntax error at a byte offset, or nothing for a one-line query. */
function syntaxErrorLine(sql: string, position: string | undefined): string {
  const offset = Number(position);
  if (!position || !Number.isInteger(offset) || offset < 0 || !sql.trim().includes('\n')) return '';
  const before = new TextDecoder().decode(new TextEncoder().encode(sql).subarray(0, offset));
  return ` See line ${before.split('\n').length} of the query.`;
}

/** Maps a failed Run to the spec's diagnostics. With the query that ran, adds DuckDB's hints. */
export function queryDiagnostic(e: unknown, ran?: { sql: string; tables: readonly string[] }): DataDiagnostic {
  const code = (e as { code?: string }).code;
  const message = engineMessage(e);
  if (code === 'CANCELLED') return error('CANCELLED', 'The query was cancelled. No result is shown; the next Run starts fresh.');
  if (code === 'TIMEOUT') {
    return error('TIME_LIMIT', `The query ran for more than ${TIME_LIMIT_MS / 1000} seconds and was stopped. No result is shown; the next Run starts fresh.`);
  }
  if (/out of memory|failed to allocate|could not allocate/i.test(message)) {
    return error('MEMORY_LIMIT', `The query needed more memory than this tab allows: ${message}`);
  }
  if (/^Permission Error/i.test(message)) {
    return error('ACCESS_DENIED', `Only the file you opened can be read. Network reads and other paths are disabled. (${message})`);
  }
  if (code === 'QUERY_FAILED' || code === undefined) {
    if (ran && ran.tables.length === 0 && /^Catalog Error: Table with name "?input"? does not exist/i.test(message)) {
      return error(
        'NO_FILE',
        'No file is open, so there is no "input" table yet. Open a file or load sample data above, or run a query that does not need a file.',
      );
    }
    const hints = ran ? errorHints(e, ran.sql, ran.tables) : [];
    return error('QUERY_ERROR', hints.length ? [sentence(message), ...hints].join(' ') : message);
  }
  return error('ENGINE_ERROR', `The local engine stopped: ${message}`);
}

/** Functions refused by name, whatever their arguments: files, dynamic SQL and engine state. */
const BLOCKED_FUNCTIONS = new Set([
  'glob',
  'sniff_csv',
  'checkpoint',
  'force_checkpoint',
  'enable_logging',
  'disable_logging',
  'write_log',
  'truncate_duckdb_logs',
  'query',
  'query_table',
  'json_execute_serialized_sql',
  // Plans SQL given as text, so the walk below never sees the functions inside it, and binding a
  // reader opens its file: json_serialize_plan('SELECT * FROM read_csv(''/user/x.csv'')') told a
  // path that exists from one that doesn't. json_serialize_sql only parses, and stays allowed.
  'json_serialize_plan',
  'getenv',
]);
/** File and external readers: read_csv, read_text, parquet_metadata, arrow_scan, sqlite_scan… */
const BLOCKED_FUNCTION = /^(?:read_|parquet_|arrow_|iceberg_|delta_|sqlite_|postgres_|mysql_)|_scan$/;
/** A table name DuckDB would read as a file (a replacement scan): it has a path, a scheme or an extension. */
const FILE_LIKE_TABLE = /[/\\:.]/;
/**
 * Table macros whose first argument (named `source`) is a table name that DuckDB resolves at bind
 * time through query_table, replacement scans included: histogram('/user/f1.csv', a) reads a file
 * by path (#173). They stay usable on "input", but only with the name written out, as a string or
 * a plain name, and never one that looks like a file.
 */
export const TABLE_NAME_FUNCTIONS: ReadonlySet<string> = new Set(['histogram', 'histogram_values']);
/**
 * TABLE_NAME_FUNCTIONS names that DuckDB also has as an ordinary aggregate or scalar function:
 * histogram(amount) is an aggregate that counts values and reads no table (duckdb_functions()
 * lists histogram as both an aggregate and a table macro; histogram_values is a table macro only).
 * A call to one of these skips the table-name check only where it certainly sits in an expression
 * (expressionPosition): DuckDB looks a table macro up only in a FROM clause, so there it binds the
 * aggregate. function-audit.test.ts fails if a name here stops being an aggregate or scalar, or if
 * another name becomes both.
 */
export const EXPRESSION_TWINS: ReadonlySet<string> = new Set(['histogram']);
/** The SELECT_NODE fields that hold expressions: the select list, WHERE, GROUP BY, HAVING and QUALIFY. */
const SELECT_EXPRESSIONS = new Set(['select_list', 'where_clause', 'group_expressions', 'having', 'qualify']);

/**
 * Whether a value found under `parent[key]` in a json_serialize_sql tree is certainly an expression.
 * Only expression nodes carry a `class` field (table references and query nodes have only `type`),
 * so anything held by an expression is one (a subquery's statement is not, and nothing inside it
 * inherits this); so is what a SELECT_NODE holds in SELECT_EXPRESSIONS. Every other place, a FROM
 * clause's TABLE_FUNCTION above all, answers false, and keeps the full check.
 */
function expressionPosition(parent: Record<string, unknown>, key: string): boolean {
  if (typeof parent.class === 'string') return true;
  return parent.type === 'SELECT_NODE' && SELECT_EXPRESSIONS.has(key);
}

/** A call to an EXPRESSION_TWINS name that is certainly an expression, with no named argument. */
function isExpressionCall(record: Record<string, unknown>, name: string, inExpression: boolean): boolean {
  if (!inExpression || !EXPRESSION_TWINS.has(name)) return false;
  if (record.class !== 'FUNCTION' && record.class !== 'WINDOW') return false;
  // The aggregate takes no named arguments; source := … is how the table macro is called.
  return Array.isArray(record.children) && record.children.every((child) => !(child as { alias?: unknown } | null)?.alias);
}

/** The table-name argument of a TABLE_NAME_FUNCTIONS call: the one named `source`, else the first. */
function tableNameArgument(children: unknown): unknown {
  if (!Array.isArray(children)) return undefined;
  // DuckDB preserves the spelling of named arguments even though it binds them case-insensitively.
  const named = children.find((child) => {
    const alias = (child as { alias?: unknown } | null)?.alias;
    return typeof alias === 'string' && alias.toLowerCase() === 'source';
  });
  return named ?? children.find((c) => !(c as { alias?: unknown } | null)?.alias);
}

/**
 * The table name a TABLE_NAME_FUNCTIONS argument spells out, or null when it is computed
 * (a concatenation, a function call, a subquery…), which this check can't read.
 */
function writtenTableName(arg: unknown): string | null {
  if (arg === null || typeof arg !== 'object') return null;
  const node = arg as Record<string, unknown>;
  if (node.class === 'CONSTANT') {
    const value = node.value as { is_null?: unknown; value?: unknown } | undefined;
    return value?.is_null === false && typeof value.value === 'string' ? value.value : null;
  }
  if (node.class === 'COLUMN_REF' && Array.isArray(node.column_names) && node.column_names.every((p) => typeof p === 'string')) {
    return (node.column_names as string[]).join('.');
  }
  return null;
}

export type BlockedReference = { kind: 'function' | 'table' | 'table-argument'; name: string };

/**
 * The first blocked function, file-like table or unreadable table-name argument in a
 * json_serialize_sql tree, or null. Only FUNCTION nodes (function_name) and BASE_TABLE nodes
 * count, so a string constant such as LIKE '%/../%' is never mistaken for a path. `inExpression`
 * says whether `node` itself is certainly an expression (expressionPosition); a top-level call is not.
 */
export function blockedReference(node: unknown, inExpression = false): BlockedReference | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = blockedReference(item, inExpression);
      if (found) return found;
    }
    return null;
  }
  if (node === null || typeof node !== 'object') return null;
  const record = node as Record<string, unknown>;
  if (typeof record.function_name === 'string') {
    const name = record.function_name.toLowerCase();
    if (BLOCKED_FUNCTIONS.has(name) || BLOCKED_FUNCTION.test(name)) return { kind: 'function', name };
    if (TABLE_NAME_FUNCTIONS.has(name) && !isExpressionCall(record, name, inExpression)) {
      const table = writtenTableName(tableNameArgument(record.children));
      if (table === null) return { kind: 'table-argument', name };
      if (FILE_LIKE_TABLE.test(table)) return { kind: 'table', name: table };
    }
  }
  if (record.type === 'BASE_TABLE' && typeof record.table_name === 'string' && FILE_LIKE_TABLE.test(record.table_name)) {
    return { kind: 'table', name: record.table_name };
  }
  for (const [key, value] of Object.entries(record)) {
    const found = blockedReference(value, expressionPosition(record, key));
    if (found) return found;
  }
  return null;
}

/**
 * A leading empty statement would turn DESCRIBE ; SELECT into two commands.
 * Blank only leading separators before the parser checks the query, preserving
 * line numbers and semicolons in comments, literals and quoted identifiers.
 */
function statementStart(sql: string, i = 0): number {
  while (i < sql.length) {
    if (/\s/.test(sql[i]!)) i++;
    else if (sql.startsWith('--', i)) {
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++;
    } else if (sql.startsWith('/*', i)) {
      i += 2;
      let depth = 1;
      while (i < sql.length && depth) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else i++;
      }
    } else break;
  }
  return i;
}

function withoutEmptyStatements(sql: string): string {
  if (sql.length > MAX_SQL_CHARS) return sql; // checkStatement reports the length before parsing.
  let start = statementStart(sql);
  if (sql[start] !== ';') return sql;
  const chars = sql.split('');
  while (sql[start] === ';') {
    chars[start] = ' ';
    start = statementStart(sql, start + 1);
  }
  return chars.join('');
}

function firstKeyword(sql: string): string {
  return /^[A-Za-z]+/.exec(sql.slice(statementStart(sql)))?.[0]?.toUpperCase() ?? '';
}

interface Serialized {
  error?: boolean;
  error_type?: string;
  error_message?: string;
  position?: string;
  statements?: unknown[];
}

/**
 * Checks the statement policy with the engine's parser. Returns null when `sql` is exactly one
 * read-only SELECT (including WITH, VALUES, FROM-first, DESCRIBE and SUMMARIZE of a query).
 */
export async function checkStatement(engine: QueryEngine, sql: string, signal?: AbortSignal): Promise<DataDiagnostic | null> {
  if (sql.length > MAX_SQL_CHARS) return error('QUERY_ERROR', `The query is longer than ${MAX_SQL_CHARS.toLocaleString('en-US')} characters.`);
  // The parser would report "unterminated quoted string", which hides the cause.
  if (sql.includes('\0')) return error('QUERY_ERROR', 'The query holds a NUL character (code 0), which SQL can\'t contain. Remove it and run again.');
  const result = await engine.query(`SELECT json_serialize_sql(${sqlString(sql)}) AS j`, { maxRows: 1, timeoutMs: 10_000, signal });
  const raw = result.rows[0]?.j;
  let parsed: Serialized;
  try {
    parsed = JSON.parse(String(raw)) as Serialized;
  } catch {
    return error('STATEMENT_BLOCKED', 'The statement could not be checked, so it was not run.');
  }
  if (parsed.error) {
    if (parsed.error_type === 'parser') {
      const message = firstLine(parsed.error_message ?? 'the query could not be parsed.');
      const where = syntaxErrorLine(sql, parsed.position);
      return error('QUERY_ERROR', `Syntax error: ${where ? sentence(message) : message}${where}`);
    }
    const keyword = firstKeyword(sql);
    if (keyword === 'PIVOT' || keyword === 'UNPIVOT') {
      return error(
        'STATEMENT_BLOCKED',
        `The ${keyword} statement form isn't a SELECT, so it can't run here. Write it as a query instead: FROM "input" ${keyword} (…), for example FROM "input" PIVOT (sum(amount) FOR region IN ('east', 'west')).`,
      );
    }
    return error(
      'STATEMENT_BLOCKED',
      'Only one read-only SELECT can run here. Writes, COPY, LOAD, ATTACH, SET, PRAGMA, CALL and EXPLAIN are blocked, even where the engine would accept them.',
    );
  }
  const count = parsed.statements?.length ?? 0;
  if (count === 0) return error('QUERY_ERROR', 'There is no query to run.');
  if (count > 1) return error('MULTIPLE_STATEMENTS', `The editor holds ${count} statements. Run one at a time: none of them ran.`);
  const blocked = blockedReference(parsed.statements);
  if (blocked?.kind === 'function') {
    return error(
      'STATEMENT_BLOCKED',
      `${blocked.name}() is blocked here. Queries read only the file you opened, as "input": functions that read or list files, run SQL from text or change the engine are disabled.`,
    );
  }
  if (blocked?.kind === 'table-argument') {
    return error(
      'STATEMENT_BLOCKED',
      `${blocked.name}() needs its table written out, as in ${blocked.name}('input', amount): a table name built by an expression can't be checked, so it isn't run.`,
    );
  }
  if (blocked?.kind === 'table') {
    return error(
      'STATEMENT_BLOCKED',
      `"${blocked.name}" looks like a file path, and only the file you opened can be read. Query it as "input".`,
    );
  }
  return null;
}

/**
 * Check the bound result before Arrow reduces BIGNUM to BLOB or rejects TIME_NS.
 * Match scalar type positions in DESCRIBE output, never SQL text. Skip quoted field
 * names and enum labels. A bare field name precedes its type, never a delimiter.
 * This also covers unnamed ROW fields such as STRUCT(BIGNUM, INTEGER).
 */
function unsupportedType(type: string): string | undefined {
  if (!type.includes('BIGNUM') && !type.includes('TIME_NS')) return undefined;
  const unquoted = type.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/g, '_');
  return /(?:^|[\s,(])(BIGNUM|TIME_NS)(?=\s*(?:$|,|\)|\[))/.exec(unquoted)?.[1];
}

async function columnTypes(engine: QueryEngine, sql: string, signal?: AbortSignal): Promise<string[] | DataDiagnostic> {
  // DESCRIBE and SUMMARIZE return metadata and cannot themselves be described.
  let described;
  try {
    described = await engine.query(`DESCRIBE ${sql}`, { maxRows: 1_000_000, timeoutMs: TIME_LIMIT_MS, signal });
  } catch (e) {
    if ((e as { code?: string }).code === 'QUERY_FAILED' && ['DESCRIBE', 'DESC', 'SHOW', 'SUMMARIZE'].includes(firstKeyword(sql))) return [];
    throw e;
  }
  if (described.truncated) return error('QUERY_ERROR', 'Too many columns to check the result types. Select fewer columns.');
  const types = described.rows.map((r) => String(r.column_type));
  for (const type of types) {
    const name = unsupportedType(type);
    if (name) return error('QUERY_ERROR', `SQL Studio cannot display or download ${name} directly. Cast the value to VARCHAR before returning it, even inside a nested result.`);
  }
  return types;
}

/**
 * One Run: check the statement, recreate "input" if a file is open and the engine restarted, run
 * with the row cap and deadline, and return the capped rows. Errors never carry partial output.
 */
export async function runQuery(
  engine: QueryEngine,
  table: ImportedTable | null,
  sql: string,
  signal?: AbortSignal,
  extras: readonly ImportedTable[] = [],
): Promise<RunOutcome> {
  try {
    sql = withoutEmptyStatements(sql);
    const blocked = await checkStatement(engine, sql, signal);
    if (blocked) return { ok: false, diagnostics: [blocked] };
    if (table) await ensureTables(engine, table, extras, signal);
    const types = await columnTypes(engine, sql, signal);
    if (!Array.isArray(types)) return { ok: false, diagnostics: [types] };
    const result = await engine.query(sql, { maxRows: MAX_ROWS + 1, timeoutMs: TIME_LIMIT_MS, signal });
    if (signal?.aborted) return { ok: false, diagnostics: [queryDiagnostic({ code: 'CANCELLED' })] };
    const rows = rowArrays(result);
    const diagnostics: DataDiagnostic[] = [];
    if (rows.length > MAX_ROWS) {
      rows.length = MAX_ROWS;
      diagnostics.push({
        level: 'warning',
        code: 'ROW_LIMIT',
        message: `The query returned more than ${MAX_ROWS.toLocaleString('en-US')} rows. This page keeps the first ${MAX_ROWS.toLocaleString('en-US')}; add LIMIT or an aggregate to see the rest.`,
      });
    }
    return { ok: true, output: { schema: result.columns.map((c, i) => [c.name, types[i] ?? c.type]), rows }, diagnostics };
  } catch (e) {
    const tables = table
      ? ['input', ...extras.map((t) => (t.relation ?? '').replace(/^"|"$/g, '').replace(/""/g, '"')).filter(Boolean)]
      : [];
    return { ok: false, diagnostics: [queryDiagnostic(e, { sql, tables })] };
  }
}

/** A dropped .sql file only fills the editor. Returns its text, or a diagnostic. */
export function sqlFromFile(name: string, bytes: Uint8Array): { ok: true; sql: string } | { ok: false; diagnostic: DataDiagnostic } {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, diagnostic: error('INVALID_FORMAT', `${name} is not UTF-8 text.`) };
  }
  if (text.length > MAX_SQL_CHARS) {
    return { ok: false, diagnostic: error('QUERY_ERROR', `${name} is longer than ${MAX_SQL_CHARS.toLocaleString('en-US')} characters.`) };
  }
  return { ok: true, sql: text.replace(/^﻿/, '') };
}

export const claimsSqlFile = (fileName: string) => /\.sql$/i.test(fileName);

/**
 * Whether a finished load may move focus into the SQL editor: not while the user is in another
 * field (the delimiter menu, the share checkbox), which a re-read must not pull them out of.
 */
export function mayTakeFocus(active: { tagName: string; isContentEditable?: boolean } | null, insideEditor: boolean): boolean {
  if (!active || insideEditor) return true;
  return !/^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName.toUpperCase()) && active.isContentEditable !== true;
}

/** The sticky site header's height, as global.css's `scroll-padding-top`: what it covers at the top. */
export const HEADER_INSET_PX = 72;

/**
 * Whether a span of the page, `top` to `bottom` in viewport pixels, is out of view (issue #85):
 * under the sticky header or past the bottom of the window. The editor and its Run button, or the
 * start of a result, are brought into view only then, so nothing moves when they already show.
 */
export function outOfView(top: number, bottom: number, viewHeight: number, inset = HEADER_INSET_PX): boolean {
  return top < inset || bottom > viewHeight;
}

/** How much of a result's start must show to count as in view: its first lines, not a sliver. */
export const RESULT_START_PX = 160;

/** How much of a result shows below a query that is kept whole on screen; see `queryFits`. */
export const RESULT_ROOM_PX = 320;

/** Whether a whole query, `height` pixels from its top to its result, leaves room for that result. */
export function queryFits(height: number, viewHeight: number, inset = HEADER_INSET_PX): boolean {
  return inset + height + RESULT_ROOM_PX <= viewHeight;
}

/** How much of the query's end stays on screen above Run when a result is brought into view. Keep in
 * step with .sql04-run-row's scroll-margin-top. */
export const EDITOR_END_PX = 112;

/**
 * How to scroll (issue #85): at once when the user prefers reduced motion, smoothly otherwise. The
 * same choice as global.css makes for the page's own scrolling.
 */
export const scrollBehavior = (reducedMotion: boolean): 'auto' | 'smooth' => (reducedMotion ? 'auto' : 'smooth');

/**
 * Downloads the full result of a query (issue #58), up to EXPORT_ROW_CAP rows. The statement
 * policy is the Run's, unchanged: `sql` must pass checkStatement. The tool then wraps it as
 * `SELECT * FROM (<sql>) LIMIT <cap + 1>`, checks that again, and hands it to the engine, which
 * writes it with its own fixed COPY to a generated /user/ path. The user never runs COPY.
 */
export async function exportQuery(
  engine: ExportEngine,
  table: ImportedTable | null,
  sql: string,
  format: ExportFormat,
  options: { signal?: AbortSignal; cap?: number; extras?: readonly ImportedTable[] } = {},
): Promise<ExportOutcome> {
  const { signal } = options;
  try {
    sql = withoutEmptyStatements(sql);
    const blocked = await checkStatement(engine, sql, signal);
    if (blocked) return { ok: false, diagnostics: [blocked] };
    const capped = cappedSelect(trimStatementEnd(sql), options.cap ?? EXPORT_ROW_CAP);
    if (await checkStatement(engine, capped, signal)) {
      return { ok: false, diagnostics: [error('EXPORT_UNAVAILABLE', 'This query runs, but it cannot be wrapped for a download. Rewrite it as a plain SELECT.')] };
    }
    if (table) await ensureTables(engine, table, options.extras ?? [], signal);
    const types = await columnTypes(engine, capped, signal);
    if (!Array.isArray(types)) return { ok: false, diagnostics: [types] };
    return await exportChecked(engine, capped, format, options);
  } catch (e) {
    return { ok: false, diagnostics: [exportDiagnostic(e)] };
  }
}
