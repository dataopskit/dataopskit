// DBX-07 Delta Lake transaction log explorer (#114). Pure: no DOM, no network, no engine.
//
// Replays the commit files of a table's _delta_log in version order, as the Delta protocol
// describes (https://github.com/delta-io/delta/blob/master/PROTOCOL.md, "Action Reconciliation"):
// the latest protocol and metaData win, and the table's files are the adds not later removed,
// keyed by (path, deletion vector id). Commit files are newline-delimited JSON with one action per
// line, named by their version zero-padded to 20 digits ("Delta Log Entries").
import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const MIB = 1024 * 1024;
export const MAX_FILES = 2_000;
export const MAX_FILE_BYTES = 32 * MIB;
export const MAX_TOTAL_BYTES = 64 * MIB;
export const MAX_LISTED_PROBLEMS = 20;

export interface LogFile {
  name: string;
  text: string;
}

export interface Dbx07Input {
  files: LogFile[];
}

export interface Dbx07Options {
  /** Active files under this size count as small. */
  smallMiB: number;
  /** A second, larger line, such as an auto-compaction target. */
  mediumMiB: number;
}

export interface Column {
  path: string;
  type: string;
  nullable: boolean;
}

export interface ProtocolInfo {
  minReaderVersion: number | null;
  minWriterVersion: number | null;
  readerFeatures: string[];
  writerFeatures: string[];
}

/** Sums of bytes and records are bigints: a large table's can pass 2^53, where numbers start to round. */
export interface CommitRow {
  version: number;
  /** ISO time from commitInfo (inCommitTimestamp, else timestamp), or null. */
  time: string | null;
  operation: string;
  engine: string | null;
  user: string | null;
  addedFiles: number;
  removedFiles: number;
  addedBytes: bigint;
  /** Sum of remove.size; null when any remove has no usable size (it is optional). */
  removedBytes: bigint | null;
  /** Sum of numRecords (physical records) from add stats; null when any add has no usable numRecords. */
  addedRecords: bigint | null;
  /** Every file action had dataChange false: files were rearranged, data unchanged (OPTIMIZE). */
  rearrangeOnly: boolean;
  schemaChanged: boolean;
  protocolChanged: boolean;
  /** Active files and bytes after this version. */
  activeFiles: number;
  activeBytes: bigint;
}

export interface SchemaChange {
  version: number;
  added: Column[];
  removed: Column[];
  typeChanged: Array<{ path: string; from: string; to: string }>;
  nullabilityChanged: Array<{ path: string; nullable: boolean }>;
  partitionColumns: { from: string[]; to: string[] } | null;
}

export interface SchemaInterval extends SchemaChange {
  fromVersion: number;
  scope: 'columns' | 'partitions' | 'both';
}

export interface SizeBin {
  label: string;
  from: number;
  to: number | null;
  count: number;
}

export interface FileHealth {
  activeFiles: number;
  totalBytes: bigint;
  minBytes: number | null;
  medianBytes: number | null;
  p90Bytes: number | null;
  maxBytes: number | null;
  /** Physical records in active files (sum of numRecords), when every one has a usable count. Includes rows a deletion vector removes. */
  totalRecords: bigint | null;
  /** Physical records minus the rows deletion vectors remove; null when either part is unknown. */
  liveRecords: bigint | null;
  under: Array<{ mib: number; count: number; share: number }>;
  bins: SizeBin[];
}

export interface TableInfo {
  id: string | null;
  name: string | null;
  provider: string | null;
  partitionColumns: string[] | null;
  createdTime: string | null;
  configuration: Array<[string, string]>;
  columns: Column[];
  protocol: ProtocolInfo | null;
}

export interface Dbx07Output {
  firstVersion: number;
  lastVersion: number;
  commitCount: number;
  /** Ranges of versions missing between the first and the last, such as "4" or "7–9". */
  missing: string[];
  /** True when replay starts at version 0 with no gaps, unreadable commits or malformed actions. */
  complete: boolean;
  table: TableInfo | null;
  commits: CommitRow[];
  schemaComplete: boolean;
  schemaVersion: number | null;
  schemaIntervals: SchemaInterval[];
  schemaChanges: SchemaChange[];
  operations: Array<{ operation: string; count: number }>;
  files: FileHealth;
}

const COMMIT_NAME = /^(\d{20})\.json$/;
const CHECKPOINT_NAME = /^\d{20}\.checkpoint(?:\.\d{10}\.\d{10})?(?:\.[0-9a-f-]{36})?\.(?:parquet|json)$/i;
const OTHER_LOG_NAME = /^(?:\d{20}\.crc|_last_checkpoint|\d{20}\.\d{20}\.compacted\.json)$/;
const ACTIONS = new Set(['add', 'remove', 'metaData', 'protocol', 'commitInfo', 'txn', 'domainMetadata', 'cdc', 'checkpointMetadata', 'sidecar']);

const BINS: ReadonlyArray<[string, number, number | null]> = [
  ['under 1 MiB', 0, 1 * MIB],
  ['1–4 MiB', 1 * MIB, 4 * MIB],
  ['4–16 MiB', 4 * MIB, 16 * MIB],
  ['16–64 MiB', 16 * MIB, 64 * MIB],
  ['64–128 MiB', 64 * MIB, 128 * MIB],
  ['128–256 MiB', 128 * MIB, 256 * MIB],
  ['256 MiB–1 GiB', 256 * MIB, 1024 * MIB],
  ['1 GiB and over', 1024 * MIB, null],
];

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** A number of rows or bytes: a whole number from 0 up. Anything else is unknown, not a count. */
const whole = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** A validated JSON number is integral if the exponent shifts every nonzero digit out of the fraction. */
function integralToken(token: string): boolean {
  const [mantissa = '', exponent = '0'] = token.split(/[eE]/);
  const point = mantissa.indexOf('.');
  const places = point < 0 ? 0 : mantissa.length - point - 1;
  const digits = mantissa.replace('-', '').replace('.', '');
  let end = digits.length;
  while (end && digits[end - 1] === '0') end--;
  return end === 0 || Number(exponent) >= places - (digits.length - end);
}

/**
 * JSON.parse can round a fraction to a safe integer (even zero). Ordinary integer counts
 * need no extra work. For decimals, exponents or escaped keys, scan the validated text,
 * skipping strings intact, and read it again only if a count must be marked unknown.
 * This also works in browsers without the JSON reviver's source argument.
 */
function parseLogJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  if (!/"(?:size|numRecords|cardinality)"\s*:\s*-?\d+[.eE]|\\u/.test(text)) return parsed;

  const value = /\s*:\s*(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/y;
  let start = 0;
  let corrected = '';
  for (let i = text.indexOf('"'); i >= 0; i = text.indexOf('"', i + 1)) {
    const keyStart = i;
    while (text[++i] !== '"') if (text[i] === '\\') i++;
    value.lastIndex = i + 1;
    const token = value.exec(text)?.[1];
    if (!token || !Number.isSafeInteger(Number(token)) || integralToken(token)) continue;
    const key: string = JSON.parse(text.slice(keyStart, i + 1));
    if (key !== 'size' && key !== 'numRecords' && key !== 'cardinality') continue;
    corrected += text.slice(start, value.lastIndex - token.length) + 'null';
    start = value.lastIndex;
  }
  return start ? JSON.parse(corrected + text.slice(start)) : parsed;
}

const diag = (level: Diagnostic['level'], code: string, message: string, path?: string): Diagnostic =>
  path === undefined ? { level, code, message } : { level, code, message, path };

/** The last path segment: a browser gives a folder's files as "_delta_log/000….json". */
export const baseName = (name: string) => name.split(/[\\/]/).pop() ?? name;

const isoTime = (ms: number | null): string | null => {
  if (ms === null) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** A Spark type as text: "long", "decimal(10,2)", "array<string>", "map<string,int>", "struct". */
export function typeName(type: unknown): string {
  if (typeof type === 'string') return type;
  if (!isObject(type)) return 'unknown';
  if (type.type === 'array') return `array<${typeName(type.elementType)}>`;
  if (type.type === 'map') return `map<${typeName(type.keyType)},${typeName(type.valueType)}>`;
  if (type.type === 'struct') return 'struct';
  return typeof type.type === 'string' ? type.type : 'unknown';
}

/**
 * Deepest nesting of objects and arrays a schemaString may have (#5). Each struct level costs
 * three (field, type, fields) and each array or map level one, so real schemas stay far below it;
 * a deeper one would overflow the stack in typeName or walk, and is read as unreadable instead.
 */
export const MAX_SCHEMA_DEPTH = 256;

/** Whether JSON text nests objects and arrays deeper than `limit`. Brackets inside strings don't count. */
export function nestsDeeperThan(text: string, limit: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92 /* \\ */) i += 1;
      else if (c === 34 /* " */) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 123 /* { */ || c === 91 /* [ */) {
      depth += 1;
      if (depth > limit) return true;
    } else if (c === 125 /* } */ || c === 93 /* ] */) depth -= 1;
  }
  return false;
}

/** Columns of a schemaString, with nested struct fields as dotted paths ("address.city"). */
export function parseSchema(schemaString: string): Column[] | null {
  if (nestsDeeperThan(schemaString, MAX_SCHEMA_DEPTH)) return null;
  let schema: unknown;
  try {
    schema = JSON.parse(schemaString);
  } catch {
    return null;
  }
  if (!isObject(schema) || schema.type !== 'struct' || !Array.isArray(schema.fields)) return null;
  const columns: Column[] = [];
  const walk = (fields: unknown[], prefix: string) => {
    for (const field of fields) {
      if (!isObject(field) || typeof field.name !== 'string') continue;
      const path = prefix + field.name;
      columns.push({ path, type: typeName(field.type), nullable: field.nullable !== false });
      if (isObject(field.type) && field.type.type === 'struct' && Array.isArray(field.type.fields)) {
        walk(field.type.fields, `${path}.`);
      }
    }
  };
  walk(schema.fields, '');
  return columns;
}

export function diffSchemas(before: Column[], after: Column[]): Omit<SchemaChange, 'version' | 'partitionColumns'> {
  const old = new Map(before.map((c) => [c.path, c]));
  const now = new Map(after.map((c) => [c.path, c]));
  const typeChanged: SchemaChange['typeChanged'] = [];
  const nullabilityChanged: SchemaChange['nullabilityChanged'] = [];
  for (const column of after) {
    const prior = old.get(column.path);
    if (!prior) continue;
    if (prior.type !== column.type) typeChanged.push({ path: column.path, from: prior.type, to: column.type });
    if (prior.nullable !== column.nullable) nullabilityChanged.push({ path: column.path, nullable: column.nullable });
  }
  return {
    added: after.filter((c) => !old.has(c.path)),
    removed: before.filter((c) => !now.has(c.path)),
    typeChanged,
    nullabilityChanged,
  };
}

/** A missing action may hide both kinds of change. A bad schemaString hides only columns.
 * Keep each last readable snapshot so a later comparison can describe the whole interval. */
class SchemaHistory {
  complete = true;
  columns: Column[] | null = null;
  columnVersion: number | null = null;
  partitions: string[] | null = null;
  readonly changes: SchemaChange[] = [];
  readonly intervals: SchemaInterval[] = [];
  private partitionVersion: number | null = null;
  private columnGap = false;
  private partitionGap = false;
  private previous = -1;

  observe(version: number, damaged: boolean, metadata: Json | null, columns: Column[] | null): boolean {
    // A commit has at most one metaData action. Once found, another broken line
    // cannot hide a second one, but a missing earlier version still leaves a gap.
    if (version !== this.previous + 1 || (!metadata && (damaged || version === 0))) {
      this.complete = false;
      this.columnGap = this.partitionGap = true;
    }
    this.previous = version;
    if (!metadata) return false;

    const list = metadata.partitionColumns;
    const partitions = Array.isArray(list) && list.every((item) => typeof item === 'string') ? list : null;
    const diff = columns && this.columns ? diffSchemas(this.columns, columns) : null;
    const prior = this.partitions;
    const partitionChange = partitions && prior &&
      (prior.length !== partitions.length || prior.some((name, i) => name !== partitions[i]))
      ? { from: prior, to: partitions } : null;

    const columnStart = this.columnGap && columns ? this.columnVersion : null;
    const partitionStart = this.partitionGap && partitions ? this.partitionVersion : null;
    const empty = { added: [], removed: [], typeChanged: [], nullabilityChanged: [] };
    // Even matching endpoints are informative. Don't count intervals as individual commits.
    if (columnStart !== null && diff) {
      const both = columnStart === partitionStart;
      this.intervals.push({
        version, fromVersion: columnStart, scope: both ? 'both' : 'columns',
        ...diff, partitionColumns: both ? partitionChange : null,
      });
    }
    if (partitionStart !== null && partitionStart !== columnStart) {
      this.intervals.push({ version, fromVersion: partitionStart, scope: 'partitions', ...empty, partitionColumns: partitionChange });
    }

    if (columns) {
      this.columns = columns;
      this.columnVersion = version;
    }
    if (partitions) {
      this.partitions = partitions;
      this.partitionVersion = version;
    }
    this.columnGap = !columns;
    this.partitionGap = !partitions;
    if (!columns || !partitions) this.complete = false;

    const exact = columnStart === null && diff ? diff : empty;
    const exactPartitions = partitionStart === null ? partitionChange : null;
    if (!exact.added.length && !exact.removed.length && !exact.typeChanged.length && !exact.nullabilityChanged.length && !exactPartitions) return false;
    this.changes.push({ version, ...exact, partitionColumns: exactPartitions });
    return true;
  }

  get currentPartitions() {
    return this.partitionGap ? null : this.partitions;
  }
}

/** The deletion vector part of a file's key: storageType + pathOrInlineDv, then "@offset" when set. */
function dvId(dv: unknown): string {
  if (!isObject(dv)) return '';
  const offset = num(dv.offset);
  return `${str(dv.storageType) ?? ''}${str(dv.pathOrInlineDv) ?? ''}${offset === null ? '' : `@${offset}`}`;
}

/**
 * Rows the deletion vector of an add removes: 0 without one, null when it can't be told. A
 * cardinality above the file's numRecords contradicts the protocol, so it counts as unknown.
 */
function deletedRecords(dv: unknown, records: number | null): number | null {
  if (dv === undefined || dv === null) return 0;
  const cardinality = isObject(dv) ? whole(dv.cardinality) : null;
  return cardinality !== null && records !== null && cardinality > records ? null : cardinality;
}

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index]!;
}

/** The versions missing between the first and the last of a sorted list, such as "4" or "7–9". */
function gaps(versions: readonly number[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < versions.length; i++) {
    const from = versions[i - 1]! + 1;
    const to = versions[i]! - 1;
    if (from <= to) out.push(from === to ? `${from}` : `${from}–${to}`);
  }
  return out;
}

const sum = (values: readonly number[]): bigint => values.reduce((total, value) => total + BigInt(value), 0n);

export const formatBytes = (bytes: number | bigint): string => {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let value = Number(bytes) / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
};

interface ActiveFile {
  size: number;
  /** numRecords: physical records in the data file. */
  records: number | null;
  /** Rows its deletion vector removes: 0 without one, null when unknown. */
  deleted: number | null;
}

export function exploreDeltaLog(input: Dbx07Input, options: Dbx07Options): ToolResult<Dbx07Output> {
  const diagnostics: Diagnostic[] = [];
  if (input.files.length > MAX_FILES) {
    return { ok: false, diagnostics: [diag('error', 'TOO_MANY_FILES', `Choose at most ${MAX_FILES.toLocaleString('en-US')} files; ${input.files.length.toLocaleString('en-US')} were given.`)] };
  }
  const total = input.files.reduce((length, f) => length + f.text.length, 0);
  if (total > MAX_TOTAL_BYTES) {
    return { ok: false, diagnostics: [diag('error', 'INPUT_TOO_LARGE', `The files hold ${formatBytes(total)}; this tool reads up to ${formatBytes(MAX_TOTAL_BYTES)} in all.`)] };
  }
  if (!(options.smallMiB > 0 && options.mediumMiB > options.smallMiB)) {
    return { ok: false, diagnostics: [diag('error', 'INVALID_THRESHOLDS', 'The second size line must be larger than the small-file line, and both above 0.')] };
  }

  // 1. Sort out the files: commits by version; checkpoints and other log files are left out.
  const commits = new Map<number, LogFile>();
  let checkpoints = 0;
  const otherLog: string[] = [];
  const unknown: string[] = [];
  for (const file of input.files) {
    const name = baseName(file.name);
    const match = COMMIT_NAME.exec(name);
    if (match) {
      const version = Number(match[1]);
      if (!Number.isSafeInteger(version)) {
        unknown.push(name);
      } else if (commits.has(version)) {
        diagnostics.push(diag('warning', 'DUPLICATE_VERSION', `Two files are version ${version}; only the first was read.`, name));
      } else {
        commits.set(version, file);
      }
    } else if (CHECKPOINT_NAME.test(name)) checkpoints++;
    else if (OTHER_LOG_NAME.test(name)) otherLog.push(name);
    else unknown.push(name);
  }
  if (checkpoints) {
    diagnostics.push(diag('info', 'CHECKPOINT_SKIPPED', `${checkpoints} checkpoint ${checkpoints === 1 ? 'file was' : 'files were'} left out: this tool reads commit JSON only, not Parquet checkpoints.`));
  }
  if (otherLog.length) {
    diagnostics.push(diag('info', 'OTHER_LOG_FILES', `Left out ${otherLog.length} other log ${otherLog.length === 1 ? 'file' : 'files'} (checksums, _last_checkpoint, compacted logs).`));
  }
  if (unknown.length) {
    diagnostics.push(diag('warning', 'NOT_A_COMMIT_FILE', `${unknown.length} ${unknown.length === 1 ? 'file is' : 'files are'} not named like a commit (20 digits, then .json) and ${unknown.length === 1 ? 'was' : 'were'} left out: ${unknown.slice(0, 5).join(', ')}${unknown.length > 5 ? ', …' : ''}.`));
  }
  if (!commits.size) {
    return {
      ok: false,
      diagnostics: [...diagnostics, diag('error', 'NO_COMMITS', 'No commit files found. Choose the .json files from a table\'s _delta_log folder, such as 00000000000000000000.json.')],
    };
  }

  const versions = [...commits.keys()].sort((a, b) => a - b);
  const firstVersion = versions[0]!;
  const missing = gaps(versions);
  if (firstVersion > 0) {
    diagnostics.push(diag('warning', 'PARTIAL_HISTORY', `The log starts at version ${firstVersion}, without versions 0–${firstVersion - 1} or a checkpoint. Active files and the schema count only what these commits wrote.`));
  }
  if (missing.length) {
    diagnostics.push(diag('warning', 'VERSION_GAP', `Versions ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', …' : ''} are missing. A Delta table's versions are contiguous, so the replay skips their changes.`));
  }

  // 2. Replay.
  const active = new Map<string, ActiveFile>();
  let activeBytes = 0n;
  let protocol: ProtocolInfo | null = null;
  let metadata: Json | null = null;
  const history = new SchemaHistory();
  const rows: CommitRow[] = [];
  const operations = new Map<string, number>();
  const problems: string[] = [];
  const incomplete: string[] = [];
  let malformed = 0;
  let unknownActions = 0;
  let unmatchedRemoves = 0;
  let untimed = 0;

  for (const version of versions) {
    const file = commits.get(version)!;
    const name = baseName(file.name);
    const row: CommitRow = {
      version,
      time: null,
      operation: '',
      engine: null,
      user: null,
      addedFiles: 0,
      removedFiles: 0,
      addedBytes: 0n,
      removedBytes: 0n,
      addedRecords: 0n,
      rearrangeOnly: false,
      schemaChanged: false,
      protocolChanged: false,
      activeFiles: 0,
      activeBytes: 0n,
    };
    // Metadata-only commits are valid too. Mark an action readable only after its validation succeeds.
    let hasAction = false;
    // A rejected add/remove affects file totals but cannot hide a schema update.
    let possibleMetadataLoss = false;
    let update: Json | null = null;
    let schema: Column[] | null = null;
    // Delta protocol evolution allows readers to ignore unrecognized actions.
    const malformedBefore = malformed;
    let fileActions = 0;
    let dataChanges = 0;
    const lines = file.text.split('\n');
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]!.trim();
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = parseLogJson(line);
      } catch {
        possibleMetadataLoss = true;
        malformed++;
        if (problems.length < MAX_LISTED_PROBLEMS) problems.push(`${name} line ${index + 1}`);
        continue;
      }
      const actions = isObject(parsed) ? Object.entries(parsed) : [];
      if (!actions.length) {
        possibleMetadataLoss = true;
        malformed++;
        if (problems.length < MAX_LISTED_PROBLEMS) problems.push(`${name} line ${index + 1}`);
        continue;
      }
      for (const [action, body] of actions) {
        if (!ACTIONS.has(action)) {
          unknownActions++;
          continue;
        }
        if (!isObject(body)) {
          if (action === 'metaData') possibleMetadataLoss = true;
          malformed++;
          if (problems.length < MAX_LISTED_PROBLEMS) problems.push(`${name} line ${index + 1}`);
          continue;
        }
        if (action === 'add') {
          const path = str(body.path);
          const size = whole(body.size);
          if (path === null || size === null) {
            malformed++;
            if (problems.length < MAX_LISTED_PROBLEMS) problems.push(`${name} line ${index + 1} (add without a path or a valid size)`);
            continue;
          }
          fileActions++;
          if (body.dataChange !== false) dataChanges++;
          let records: number | null = null;
          const statsText = str(body.stats);
          if (statsText) {
            try {
              const stats: unknown = parseLogJson(statsText);
              records = isObject(stats) ? whole(stats.numRecords) : null;
            } catch {
              records = null;
            }
          }
          row.addedFiles++;
          row.addedBytes += BigInt(size);
          row.addedRecords = row.addedRecords === null || records === null ? null : row.addedRecords + BigInt(records);
          const key = `${path}\u0000${dvId(body.deletionVector)}`;
          const prior = active.get(key);
          if (prior) activeBytes -= BigInt(prior.size);
          active.set(key, { size, records, deleted: deletedRecords(body.deletionVector, records) });
          activeBytes += BigInt(size);
        } else if (action === 'remove') {
          const path = str(body.path);
          if (path === null) {
            malformed++;
            if (problems.length < MAX_LISTED_PROBLEMS) problems.push(`${name} line ${index + 1} (remove without path)`);
            continue;
          }
          fileActions++;
          if (body.dataChange !== false) dataChanges++;
          row.removedFiles++;
          const size = whole(body.size);
          row.removedBytes = row.removedBytes === null || size === null ? null : row.removedBytes + BigInt(size);
          const key = `${path}\u0000${dvId(body.deletionVector)}`;
          const prior = active.get(key);
          if (prior) {
            activeBytes -= BigInt(prior.size);
            active.delete(key);
          } else unmatchedRemoves++;
        } else if (action === 'protocol') {
          protocol = {
            minReaderVersion: num(body.minReaderVersion),
            minWriterVersion: num(body.minWriterVersion),
            readerFeatures: Array.isArray(body.readerFeatures) ? body.readerFeatures.filter((f): f is string => typeof f === 'string') : [],
            writerFeatures: Array.isArray(body.writerFeatures) ? body.writerFeatures.filter((f): f is string => typeof f === 'string') : [],
          };
          row.protocolChanged = true;
        } else if (action === 'metaData') {
          update = body;
          schema = typeof body.schemaString === 'string' ? parseSchema(body.schemaString) : null;
          if (!schema) {
            diagnostics.push(diag('warning', 'SCHEMA_UNREADABLE', `The schema in version ${version} could not be read.`, name));
          }
          metadata = body;
        } else if (action === 'commitInfo') {
          row.time = isoTime(num(body.inCommitTimestamp) ?? num(body.timestamp));
          row.operation = str(body.operation) ?? '';
          row.engine = str(body.engineInfo);
          row.user = str(body.userName);
        }
        hasAction = true;
      }
    }
    if (!hasAction || malformed > malformedBefore) incomplete.push(name);
    row.schemaChanged = history.observe(version, possibleMetadataLoss || !file.text.trim(), update, schema);
    if (!hasAction) continue;
    row.rearrangeOnly = fileActions > 0 && dataChanges === 0;
    if (!row.operation) row.operation = 'No commitInfo';
    if (row.time === null) untimed++;
    row.activeFiles = active.size;
    row.activeBytes = activeBytes;
    rows.push(row);
    operations.set(row.operation, (operations.get(row.operation) ?? 0) + 1);
  }

  if (incomplete.length) {
    const names = incomplete.slice(0, MAX_LISTED_PROBLEMS).join(', ');
    const affected = incomplete.length > MAX_LISTED_PROBLEMS ? `${names} and ${incomplete.length - MAX_LISTED_PROBLEMS} more` : names;
    if (!rows.length) {
      diagnostics.push(diag('error', 'NO_READABLE_ACTIONS', `No readable Delta actions in ${affected}. Choose commit JSON files with one action per line.`));
      return { ok: false, diagnostics };
    }
    diagnostics.push(diag('warning', 'INCOMPLETE_COMMITS',
      `Could not read all actions in ${affected}. Counts and schema reflect only the actions that could be read.`));
  }
  if (malformed) {
    diagnostics.push(diag('warning', 'MALFORMED_LINE', `${malformed} ${malformed === 1 ? 'line was' : 'lines were'} not a valid action and ${malformed === 1 ? 'was' : 'were'} left out: ${problems.join(', ')}${malformed > problems.length ? ', …' : ''}.`));
  }
  if (unknownActions) {
    diagnostics.push(diag('info', 'UNKNOWN_ACTION', `${unknownActions} ${unknownActions === 1 ? 'action has' : 'actions have'} a name this tool doesn't know and ${unknownActions === 1 ? 'was' : 'were'} left out.`));
  }
  if (unmatchedRemoves) {
    diagnostics.push(diag('info', 'UNMATCHED_REMOVE', `${unmatchedRemoves} ${unmatchedRemoves === 1 ? 'remove names a file' : 'removes name files'} not added in these commits${firstVersion > 0 || missing.length ? ', which is expected without the earlier history' : ''}.`));
  }
  if (untimed) {
    diagnostics.push(diag('info', 'NO_TIMESTAMP', `${untimed} ${untimed === 1 ? 'commit has' : 'commits have'} no commitInfo time. Delta then uses the file's modification time, which a dropped file doesn't carry.`));
  }

  // 3. File health of the active files.
  const files = [...active.values()];
  const sizes = files.map((f) => f.size).sort((a, b) => a - b);
  const totalRecords = files.length && files.every((f) => f.records !== null) ? sum(files.map((f) => f.records!)) : null;
  const liveRecords = totalRecords !== null && files.every((f) => f.deleted !== null) ? totalRecords - sum(files.map((f) => f.deleted!)) : null;
  const under = [options.smallMiB, options.mediumMiB].map((mib) => {
    const count = sizes.filter((s) => s < mib * MIB).length;
    return { mib, count, share: sizes.length ? count / sizes.length : 0 };
  });
  const bins = BINS.map(([label, from, to]) => ({
    label,
    from,
    to,
    count: sizes.filter((s) => s >= from && (to === null || s < to)).length,
  }));

  const table: TableInfo | null = metadata
    ? {
        id: str(metadata.id),
        name: str(metadata.name),
        provider: isObject(metadata.format) ? str(metadata.format.provider) : null,
        partitionColumns: history.currentPartitions,
        createdTime: isoTime(num(metadata.createdTime)),
        configuration: isObject(metadata.configuration)
          ? Object.entries(metadata.configuration).map(([k, v]) => [k, String(v)] as [string, string]).sort(([a], [b]) => a.localeCompare(b))
          : [],
        columns: history.columns ?? [],
        protocol,
      }
    : null;
  if (!metadata) {
    diagnostics.push(diag('info', 'NO_METADATA', 'No metaData action in these commits, so the schema and table properties are unknown. Add version 0 or the commit that last changed the schema.'));
  }

  return {
    ok: true,
    output: {
      firstVersion: rows[0]!.version,
      lastVersion: rows[rows.length - 1]!.version,
      commitCount: rows.length,
      missing,
      complete: firstVersion === 0 && missing.length === 0 && incomplete.length === 0,
      table,
      commits: rows,
      schemaComplete: history.complete,
      schemaVersion: history.columnVersion,
      schemaIntervals: history.intervals,
      schemaChanges: history.changes,
      operations: [...operations].map(([operation, count]) => ({ operation, count })).sort((a, b) => b.count - a.count || a.operation.localeCompare(b.operation)),
      files: {
        activeFiles: sizes.length,
        totalBytes: activeBytes,
        minBytes: sizes[0] ?? null,
        medianBytes: percentile(sizes, 0.5),
        p90Bytes: percentile(sizes, 0.9),
        maxBytes: sizes[sizes.length - 1] ?? null,
        totalRecords,
        liveRecords,
        under,
        bins,
      },
    },
    diagnostics,
  };
}
