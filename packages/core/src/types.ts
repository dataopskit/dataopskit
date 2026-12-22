import type { ZodType } from './zod.ts';

export type Category =
  | 'sql'
  | 'data'
  | 'snowflake'
  | 'databricks'
  | 'orchestration'
  | 'cloud'
  | 'networking'
  | 'identity'
  | 'streaming'
  | 'observability'
  | 'software'
  | 'analytics';

export type Role = 'D' | 'A' | 'P' | 'S';

export type PortType = 'Table' | 'SQL' | 'JSON' | 'Text' | 'Graph' | 'File';

export type ToolStatus = 'planned' | 'wip' | 'beta' | 'stable';

export type NetworkMode = 'assets-only' | 'opt-in';

export type ShareInputPolicy = 'never' | 'opt-in';

/**
 * How the drop zone recognizes a file a tool can open (issue #62; see detect.ts).
 * A tool matches when any one of its matchers does. A matcher matches when every rule it sets holds:
 * - `extensions` / `mimeTypes`: the name ends with one of the extensions, or the browser's type is one of the types.
 * - `namePattern`: the file's basename matches this regular expression source (e.g. `^\\d{20}\\.json$` for Delta commits).
 * - `magic`: the file starts with one of these byte prefixes, written as Latin-1 text (e.g. 'PAR1').
 *   A matcher without `magic` matches text content only, so a renamed binary file is never offered to a text tool.
 * - `jsonKeys`: the content is JSON (a document, or NDJSON's first record) whose top-level object, or an
 *   array's first object, has all these keys. An empty list accepts any JSON object or array. When the file is
 *   longer than the sample and does not parse, the keys must appear among the top-level keys the object opens
 *   with in the sample (a large dbt manifest is one minified line).
 * - `csvColumns`: the first line is a header naming all these columns (case-insensitive, any order).
 * - `textPattern`: the whole trimmed text matches this regular expression source.
 */
export interface FileMatcher {
  extensions?: readonly string[];
  mimeTypes?: readonly string[];
  namePattern?: string;
  jsonKeys?: readonly string[];
  magic?: readonly string[];
  csvColumns?: readonly string[];
  textPattern?: string;
  /** What a file this matcher accepts is, for people, e.g. "Snowflake metering export". */
  label?: string;
  /**
   * The input limit for files this matcher accepts, when it is not the tool's own
   * (limits.maxInputBytes): Data Studio reads each format up to a different size (issue #57).
   */
  maxInputBytes?: number;
}

export interface ToolLimits {
  maxInputBytes?: number;
  maxRows?: number;
  maxColumns?: number;
  timeoutMs?: number;
  notes: readonly string[];
}

export type DiagnosticLevel = 'error' | 'warning' | 'info';

export interface Diagnostic {
  level: DiagnosticLevel;
  code: string;
  message: string;
  path?: string;
}

export interface Evidence {
  label: string;
  value: string;
  source?: string;
}

export type ToolResult<Out> =
  | {
      ok: true;
      output: Out;
      diagnostics: Diagnostic[];
      evidence?: Evidence[];
    }
  | {
      ok: false;
      diagnostics: Diagnostic[];
    };

export interface QueryColumn {
  name: string;
  type: string;
}

export interface QueryResult {
  columns: QueryColumn[];
  /**
   * One object per row, keyed by column name (repeated names are made unique).
   * Exact numbers (BIGINT, HUGEINT, DECIMAL) are decimal strings, never JS numbers.
   */
  rows: Record<string, unknown>[];
  /** Number of rows returned, at most `maxRows`. */
  rowCount: number;
  /** True when the query produced more rows than `maxRows`. */
  truncated: boolean;
}

/** A file registered with the engine. SQL refers to it by `path`, never by the user's file name. */
export interface RegisteredFile {
  /** Engine-generated path under /user/, e.g. "/user/f1.csv". */
  path: string;
  /** The name the user's file had. Display only. */
  name: string;
  size: number;
}

export interface QueryOptions {
  maxRows?: number;
  /** Time limit for this query. Past it, the engine stops the query and restarts. */
  timeoutMs?: number;
  /** Aborting cancels the query. The engine restarts. */
  signal?: AbortSignal;
}

/**
 * Thin query-engine contract (D-016).
 * Shaped by the first workflow (Data Studio lite); grow only when a workflow needs more.
 */
export interface QueryEngine {
  registerFile(name: string, data: File | Uint8Array): Promise<RegisteredFile>;
  query(sql: string, opts?: QueryOptions): Promise<QueryResult>;
}

export interface ToolContext {
  engine?: QueryEngine;
  signal: AbortSignal;
}

export interface ToolSample<In, Opt> {
  label?: string;
  input: In;
  options: Opt;
}

export interface ToolDef<In, Opt, Out> {
  id: string;
  slug: string;
  name: string;
  summary: string;
  /**
   * Lower-case search synonyms an engineer might type instead of the tool's name ("crontab",
   * "unix time", "great expectations"). Search only: never shown, never sent anywhere.
   */
  keywords?: readonly string[];
  category: Category;
  roles: readonly Role[];
  inputs: readonly PortType[];
  outputs: readonly PortType[];
  detects?: readonly FileMatcher[];
  network: NetworkMode;
  shareInput: ShareInputPolicy;
  status: ToolStatus;
  inputSchema: ZodType<In>;
  optionsSchema: ZodType<Opt>;
  limits: ToolLimits;
  sample: ToolSample<In, Opt>;
  related?: readonly string[];
  run(input: In, options: Opt, ctx: ToolContext): Promise<ToolResult<Out>>;
}
