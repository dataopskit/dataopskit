/**
 * SQL-13 Warehouse data type mapper (#116). Parses a column type as one platform writes it, turns it
 * into a neutral description (TypeSpec), and writes that for another platform, with an exactness
 * rating and the pitfalls on the way. Pure TypeScript: no DOM, no network, no engine.
 *
 * Vendor facts and their sources are listed in spec.md. Where this file follows SQL-07 (Schema to
 * DDL), it writes the same text, so the two tools agree on the four targets they share.
 */
import type { Diagnostic, ToolResult } from '@dataopskit/core';

export const PLATFORMS = ['snowflake', 'delta', 'bigquery', 'postgres', 'teradata', 'duckdb'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const PLATFORM_NAMES: Record<Platform, string> = {
  snowflake: 'Snowflake',
  delta: 'Databricks Delta',
  bigquery: 'BigQuery',
  postgres: 'PostgreSQL',
  teradata: 'Teradata',
  duckdb: 'DuckDB',
};

/** Worst last. A mapping's rating is the worst of its notes; info notes do not count. */
export const RATINGS = ['exact', 'precision-check', 'behavior-diff', 'unsupported'] as const;
export type Rating = (typeof RATINGS)[number];

export const RATING_NAMES: Record<Rating, string> = {
  exact: 'Exact',
  'precision-check': 'Check precision',
  'behavior-diff': 'Behaves differently',
  unsupported: 'No equivalent',
};

export const MAX_INPUT_BYTES = 16 * 1024;
export const MAX_LINES = 200;
/** Maximum depth of nested ARRAY, LIST, STRUCT, MAP, OBJECT, ROW or [] types. */
export const MAX_NESTING_DEPTH = 64;
/**
 * Maximum declared length for PostgreSQL VARCHAR(n) and CHAR(n) (10,485,760 characters).
 * Source: PostgreSQL character types documentation (https://www.postgresql.org/docs/current/datatype-character.html).
 */
export const POSTGRES_TEXT_MAX = 10_485_760;
/** SQL-07's proposed Teradata text width (its spec.md note 2): an editable starting point. */
export const TERADATA_TEXT_WIDTH = 256;

// ---------------------------------------------------------------------------
// The neutral description

export type TzKind = 'none' | 'instant' | 'offset';
export type IntervalFields = 'year-month' | 'day-time' | 'mixed';

export type TypeSpec =
  | { kind: 'int'; bits: 8 | 16 | 32 | 64 | 128; unsigned: boolean }
  /** precision null: unconstrained (PostgreSQL numeric, Teradata NUMBER). intAlias: Snowflake INT and friends. */
  | { kind: 'decimal'; precision: number | null; scale: number | null; intAlias?: boolean }
  | { kind: 'float'; bits: 32 | 64 }
  | { kind: 'bool' }
  /** length null: no declared limit. fixed: blank-padded CHAR. */
  | { kind: 'string'; length: number | null; fixed: boolean }
  | { kind: 'binary'; length: number | null; fixed: boolean }
  | { kind: 'date' }
  | { kind: 'time'; precision: number; tz: boolean }
  /** none: wall-clock time. instant: a point in time, no offset kept. offset: a point in time with its offset. */
  | { kind: 'timestamp'; precision: number; tz: TzKind }
  | { kind: 'interval'; fields: IntervalFields }
  | { kind: 'json'; flavor: 'variant' | 'json' | 'jsonb' }
  | { kind: 'array'; element: TypeSpec }
  | { kind: 'struct'; fields: { name: string; type: TypeSpec }[] }
  | { kind: 'map'; key: TypeSpec; value: TypeSpec }
  | { kind: 'uuid' };

export interface Note {
  /** A rating, or info for a note that changes nothing. */
  level: Rating | 'info';
  code: string;
  message: string;
}

export interface Parsed {
  spec: TypeSpec;
  /** What the source platform means by this spelling (defaults, aliases). */
  notes: Note[];
}

export interface Mapped {
  sql: string;
  rating: Rating;
  notes: Note[];
}

const note = (level: Note['level'], code: string, message: string): Note => ({ level, code, message });

export function worst(notes: readonly Note[]): Rating {
  let i = 0;
  for (const n of notes) if (n.level !== 'info') i = Math.max(i, RATINGS.indexOf(n.level));
  return RATINGS[i]!;
}

// ---------------------------------------------------------------------------
// Lexer

type Token =
  | { t: 'word'; v: string; raw: string }
  | { t: 'num'; v: number }
  | { t: 'punct'; v: '(' | ')' | '<' | '>' | ',' | ':' | '[' | ']' };

class ParseError extends Error {}

function lex(text: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j]!)) j++;
      const raw = text.slice(i, j);
      out.push({ t: 'word', v: raw.toUpperCase(), raw });
      i = j;
    } else if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < text.length && /[0-9]/.test(text[j]!)) j++;
      out.push({ t: 'num', v: Number(text.slice(i, j)) });
      i = j;
    } else if (c === '"' || c === '`') {
      const end = text.indexOf(c, i + 1);
      if (end < 0) throw new ParseError(`A quoted name is not closed (${c}).`);
      const raw = text.slice(i + 1, end);
      out.push({ t: 'word', v: raw.toUpperCase(), raw });
      i = end + 1;
    } else if ('()<>,:[]'.includes(c)) {
      out.push({ t: 'punct', v: c as '(' });
      i++;
    } else {
      throw new ParseError(`"${c}" is not part of a type name.`);
    }
  }
  return out;
}

const COMPLEX = new Set(['ARRAY', 'STRUCT', 'MAP', 'OBJECT', 'LIST', 'ROW']);

class Parser {
  private i = 0;
  readonly notes: Note[] = [];
  constructor(
    private readonly tokens: Token[],
    private readonly platform: Platform,
  ) {}

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.i + offset];
  }
  private isPunct(v: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t?.t === 'punct' && t.v === v;
  }
  private expect(v: string) {
    if (!this.isPunct(v)) throw new ParseError(`Expected "${v}"${this.where()}.`);
    this.i++;
  }
  private where(): string {
    const t = this.peek();
    return t ? ` before "${t.t === 'num' ? t.v : t.v}"` : ' at the end';
  }
  done(): boolean {
    return this.i >= this.tokens.length;
  }

  type(depth = 0): TypeSpec {
    let spec = this.base(depth);
    let arrayDepth = depth;
    // PostgreSQL and DuckDB arrays: INTEGER[], INTEGER[3], TEXT[][]
    while (this.isPunct('[')) {
      arrayDepth++;
      if (arrayDepth > MAX_NESTING_DEPTH) {
        throw new ParseError(`Type nesting is deeper than ${MAX_NESTING_DEPTH} levels.`);
      }
      this.i++;
      if (this.peek()?.t === 'num') this.i++;
      this.expect(']');
      spec = { kind: 'array', element: spec };
    }
    return spec;
  }

  private base(depth: number): TypeSpec {
    const first = this.peek();
    if (first?.t !== 'word') throw new ParseError(`Expected a type name${this.where()}.`);
    if (COMPLEX.has(first.v) && (this.isPunct('<', 1) || this.isPunct('(', 1))) return this.complex(first.v, depth);
    // A scalar: words and number lists, up to a delimiter.
    const words: string[] = [];
    const args: number[] = [];
    while (!this.done()) {
      const t = this.peek()!;
      if (t.t === 'word') {
        words.push(t.v);
        this.i++;
      } else if (t.t === 'punct' && t.v === '(') {
        this.i++;
        while (!this.isPunct(')')) {
          const n = this.peek();
          if (n?.t === 'num') args.push(n.v);
          else if (n?.t === 'word' && n.v === 'MAX') args.push(Number.POSITIVE_INFINITY);
          else if (!(n?.t === 'punct' && n.v === ',')) throw new ParseError(`Expected a number in brackets${this.where()}.`);
          this.i++;
        }
        this.i++;
      } else break;
    }
    const joined = ` ${words.join(' ')} `.replace(/ (NOT )?NULL /g, ' ');
    if (this.platform !== 'teradata') return resolveScalar(this.platform, joined.trim(), args, this.notes);
    // Teradata: CHARACTER SET and CASESPECIFIC do not change the type, but CASESPECIFIC changes comparisons.
    const notCs = / NOT (CASESPECIFIC|CS) /.test(joined);
    const cs = !notCs && / (CASESPECIFIC|CS) /.test(joined);
    const bare = joined.replace(/ (NOT )?(CASESPECIFIC|CS) /g, ' ').replace(/ (CHARACTER|CHAR) SET \w+ /g, ' ').trim().replace(/\s+/g, ' ');
    const mark = this.notes.length;
    const spec = resolveScalar(this.platform, bare, args, this.notes);
    if (spec.kind === 'string' && (cs || notCs)) {
      const kept = this.notes.splice(mark).filter((n) => n.code !== 'CASE_INSENSITIVE');
      this.notes.push(...(notCs ? [caseNote(true)] : []), ...kept);
    }
    return spec;
  }

  private complex(name: string, depth: number): TypeSpec {
    if (depth + 1 > MAX_NESTING_DEPTH) {
      throw new ParseError(`Type nesting is deeper than ${MAX_NESTING_DEPTH} levels.`);
    }
    this.i++;
    const angle = this.isPunct('<');
    const close = angle ? '>' : ')';
    this.i++;
    if (name === 'ARRAY' || name === 'LIST') {
      const element = this.type(depth + 1);
      this.expect(close);
      return { kind: 'array', element };
    }
    if (name === 'MAP') {
      const key = this.type(depth + 1);
      this.expect(',');
      const value = this.type(depth + 1);
      this.expect(close);
      return { kind: 'map', key, value };
    }
    // STRUCT<a: INT, b STRING>, STRUCT(a INT), OBJECT(a INT), ROW(a INT)
    const fields: { name: string; type: TypeSpec }[] = [];
    while (!this.isPunct(close)) {
      const n = this.peek();
      if (n?.t !== 'word') throw new ParseError(`Expected a field name${this.where()}.`);
      this.i++;
      if (this.isPunct(':')) this.i++;
      fields.push({ name: n.raw, type: this.type(depth + 1) });
      if (this.isPunct(',')) this.i++;
      else if (!this.isPunct(close)) throw new ParseError(`Expected "," or "${close}"${this.where()}.`);
    }
    this.i++;
    if (fields.length === 0) throw new ParseError(`${name} has no fields.`);
    return { kind: 'struct', fields };
  }
}

const caseNote = (explicit: boolean): Note =>
  note(
    'behavior-diff',
    'CASE_INSENSITIVE',
    explicit
      ? 'NOT CASESPECIFIC: Teradata compares these values ignoring case. The other platforms compare text case-sensitively by default, so joins, GROUP BY and = can match fewer rows.'
      : 'In Teradata session mode, character columns default to NOT CASESPECIFIC, so Teradata compares them ignoring case (ANSI mode is case-sensitive). The other platforms compare case-sensitively by default, so joins, GROUP BY and = can match fewer rows. (Teradata default: unverified.)',
  );

// ---------------------------------------------------------------------------
// Source spellings

const int = (bits: 8 | 16 | 32 | 64 | 128, unsigned = false): TypeSpec => ({ kind: 'int', bits, unsigned });
const dec = (precision: number | null, scale: number | null, intAlias = false): TypeSpec =>
  intAlias ? { kind: 'decimal', precision, scale, intAlias } : { kind: 'decimal', precision, scale };
/** VARCHAR(MAX) and other non-finite lengths mean no declared limit. */
const len = (n: number | null) => (n !== null && Number.isFinite(n) ? n : null);
const str = (length: number | null, fixed = false): TypeSpec => ({ kind: 'string', length: len(length), fixed: fixed && len(length) !== null });
const bin = (length: number | null, fixed = false): TypeSpec => ({ kind: 'binary', length: len(length), fixed: fixed && len(length) !== null });
const ts = (precision: number, tz: TzKind): TypeSpec => ({ kind: 'timestamp', precision, tz });
const time = (precision: number, tz = false): TypeSpec => ({ kind: 'time', precision, tz });

function intervalFields(words: string): IntervalFields | null {
  const m = /^INTERVAL(?: (YEAR|MONTH|DAY|HOUR|MINUTE|SECOND)(?: TO (YEAR|MONTH|DAY|HOUR|MINUTE|SECOND))?)?$/.exec(words);
  if (!m) return null;
  if (!m[1]) return 'mixed';
  const ym = (f: string) => f === 'YEAR' || f === 'MONTH';
  if (m[2] && ym(m[1]) !== ym(m[2])) throw new ParseError(`INTERVAL ${m[1]} TO ${m[2]} mixes year-month and day-time fields.`);
  return ym(m[1]) ? 'year-month' : 'day-time';
}

function checkPrecision(p: number, max: number, what: string) {
  if (!Number.isFinite(p) || p > max) throw new ParseError(`${what} precision ${p} is above the maximum, ${max}.`);
}

function decimalOf(platform: Platform, args: number[], defaults: [number | null, number | null], max: number): TypeSpec {
  const [p, s] = [args[0] ?? defaults[0], args.length ? (args[1] ?? 0) : defaults[1]];
  if (p !== null) {
    if (!Number.isFinite(p) || p < 1 || p > max) throw new ParseError(`Precision ${p} is outside 1 to ${max} in ${PLATFORM_NAMES[platform]}.`);
    if (s !== null && s > p) throw new ParseError(`Scale ${s} is larger than precision ${p}.`);
  }
  return dec(p, s);
}

type Resolver = (args: number[], notes: Note[]) => TypeSpec;

const SNOWFLAKE: Record<string, Resolver> = {
  NUMBER: (a, n) => {
    if (!a.length) n.push(note('info', 'BARE_NUMBER', 'Snowflake NUMBER without precision is NUMBER(38,0).'));
    return decimalOf('snowflake', a, [38, 0], 38);
  },
  INT: (_, n) => {
    n.push(note('info', 'SNOWFLAKE_INT', 'Snowflake INT, INTEGER, BIGINT, SMALLINT, TINYINT and BYTEINT are all NUMBER(38,0): any of them can hold 38 digits.'));
    return dec(38, 0, true);
  },
  FLOAT: (_, n) => {
    n.push(note('info', 'SNOWFLAKE_FLOAT', 'Every Snowflake floating type (FLOAT, FLOAT4, FLOAT8, DOUBLE, REAL) is a 64-bit double.'));
    return { kind: 'float', bits: 64 };
  },
  VARCHAR: (a) => str(a[0] ?? null),
  CHAR: (a, n) => {
    n.push(note('info', 'SNOWFLAKE_CHAR', 'Snowflake CHAR is VARCHAR with a length: values are not padded with blanks.'));
    return str(a[0] ?? 1);
  },
  BINARY: (a) => bin(a[0] ?? null),
  BOOLEAN: () => ({ kind: 'bool' }),
  DATE: () => ({ kind: 'date' }),
  TIME: (a) => time(a[0] ?? 9),
  TIMESTAMP: (a, n) => {
    n.push(note('behavior-diff', 'TIMESTAMP_MAPPING', 'Bare TIMESTAMP in Snowflake follows the TIMESTAMP_TYPE_MAPPING parameter, TIMESTAMP_NTZ by default. Check the account and session setting; this tool assumes the default.'));
    return ts(a[0] ?? 9, 'none');
  },
  TIMESTAMP_NTZ: (a) => ts(a[0] ?? 9, 'none'),
  TIMESTAMP_LTZ: (a) => ts(a[0] ?? 9, 'instant'),
  TIMESTAMP_TZ: (a) => ts(a[0] ?? 9, 'offset'),
  VARIANT: () => ({ kind: 'json', flavor: 'variant' }),
  OBJECT: () => ({ kind: 'json', flavor: 'variant' }),
  ARRAY: (_, n) => {
    n.push(note('info', 'SEMI_STRUCTURED_ARRAY', 'A Snowflake ARRAY without an element type holds VARIANT values.'));
    return { kind: 'array', element: { kind: 'json', flavor: 'variant' } };
  },
};
for (const a of ['DECIMAL', 'NUMERIC', 'DEC']) SNOWFLAKE[a] = (args) => decimalOf('snowflake', args, [38, 0], 38);
for (const a of ['INTEGER', 'BIGINT', 'SMALLINT', 'TINYINT', 'BYTEINT']) SNOWFLAKE[a] = SNOWFLAKE.INT!;
for (const a of ['FLOAT4', 'FLOAT8', 'DOUBLE', 'DOUBLE PRECISION', 'REAL']) SNOWFLAKE[a] = SNOWFLAKE.FLOAT!;
for (const a of ['STRING', 'TEXT', 'CHAR VARYING', 'CHARACTER VARYING', 'NVARCHAR', 'NVARCHAR2', 'NCHAR VARYING']) SNOWFLAKE[a] = SNOWFLAKE.VARCHAR!;
for (const a of ['CHARACTER', 'NCHAR']) SNOWFLAKE[a] = SNOWFLAKE.CHAR!;
SNOWFLAKE.VARBINARY = SNOWFLAKE.BINARY!;
SNOWFLAKE.DATETIME = SNOWFLAKE.TIMESTAMP_NTZ!;
for (const a of ['TIMESTAMPNTZ', 'TIMESTAMP WITHOUT TIME ZONE']) SNOWFLAKE[a] = SNOWFLAKE.TIMESTAMP_NTZ!;
for (const a of ['TIMESTAMPLTZ', 'TIMESTAMP WITH LOCAL TIME ZONE']) SNOWFLAKE[a] = SNOWFLAKE.TIMESTAMP_LTZ!;
for (const a of ['TIMESTAMPTZ', 'TIMESTAMP WITH TIME ZONE']) SNOWFLAKE[a] = SNOWFLAKE.TIMESTAMP_TZ!;

const DELTA: Record<string, Resolver> = {
  TINYINT: () => int(8),
  SMALLINT: () => int(16),
  INT: () => int(32),
  BIGINT: () => int(64),
  DECIMAL: (a, n) => {
    if (!a.length) n.push(note('info', 'BARE_DECIMAL', 'Databricks DECIMAL without precision is DECIMAL(10,0).'));
    return decimalOf('delta', a, [10, 0], 38);
  },
  FLOAT: (_, n) => {
    n.push(note('info', 'DELTA_FLOAT', 'Databricks FLOAT and REAL are 4-byte single precision; DOUBLE is 8-byte.'));
    return { kind: 'float', bits: 32 };
  },
  DOUBLE: () => ({ kind: 'float', bits: 64 }),
  BOOLEAN: () => ({ kind: 'bool' }),
  STRING: () => str(null),
  VARCHAR: (a) => str(a[0] ?? null),
  CHAR: (a) => str(a[0] ?? 1, true),
  BINARY: () => bin(null),
  DATE: () => ({ kind: 'date' }),
  TIME: (a) => time(a[0] ?? 6),
  TIMESTAMP: (a) => ts(a[0] ?? 6, 'instant'),
  TIMESTAMP_NTZ: (a) => ts(a[0] ?? 6, 'none'),
  VARIANT: () => ({ kind: 'json', flavor: 'variant' }),
};
Object.assign(DELTA, { BYTE: DELTA.TINYINT, SHORT: DELTA.SMALLINT, INTEGER: DELTA.INT, LONG: DELTA.BIGINT, DEC: DELTA.DECIMAL, NUMERIC: DELTA.DECIMAL, REAL: DELTA.FLOAT, TIMESTAMP_LTZ: DELTA.TIMESTAMP });

const BIGQUERY: Record<string, Resolver> = {
  INT64: () => int(64),
  NUMERIC: (a, n) => {
    if (!a.length) n.push(note('info', 'BARE_NUMERIC', 'BigQuery NUMERIC without parameters has precision 38 and scale 9: at most 29 digits before the point.'));
    const [p, s] = [a[0] ?? 38, a.length ? (a[1] ?? 0) : 9];
    if (s > 9 || p < Math.max(1, s) || p > s + 29) throw new ParseError(`NUMERIC(${p},${s}) is not valid in BigQuery: the scale is at most 9 and the precision at most scale + 29.`);
    return dec(p, s);
  },
  BIGNUMERIC: (a, n) => {
    if (!a.length) {
      n.push(note('info', 'BARE_BIGNUMERIC', 'BigQuery BIGNUMERIC without parameters holds about 76.8 digits with scale 38; this tool treats it as precision 76.'));
      return dec(76, 38);
    }
    const [p, s] = [a[0]!, a[1] ?? 0];
    if (s > 38 || p < Math.max(1, s) || p > s + 38) throw new ParseError(`BIGNUMERIC(${p},${s}) is not valid in BigQuery: the scale is at most 38 and the precision at most scale + 38.`);
    return dec(p, s);
  },
  FLOAT64: () => ({ kind: 'float', bits: 64 }),
  BOOL: () => ({ kind: 'bool' }),
  STRING: (a) => str(a[0] ?? null),
  BYTES: (a) => bin(a[0] ?? null),
  DATE: () => ({ kind: 'date' }),
  TIME: () => time(6),
  DATETIME: () => ts(6, 'none'),
  TIMESTAMP: () => ts(6, 'instant'),
  INTERVAL: () => ({ kind: 'interval', fields: 'mixed' }),
  JSON: () => ({ kind: 'json', flavor: 'json' }),
};
for (const a of ['INT', 'SMALLINT', 'INTEGER', 'BIGINT', 'TINYINT', 'BYTEINT']) BIGQUERY[a] = BIGQUERY.INT64!;
Object.assign(BIGQUERY, { DECIMAL: BIGQUERY.NUMERIC, BIGDECIMAL: BIGQUERY.BIGNUMERIC, BOOLEAN: BIGQUERY.BOOL });

const POSTGRES: Record<string, Resolver> = {
  SMALLINT: () => int(16),
  INTEGER: () => int(32),
  BIGINT: () => int(64),
  SERIAL: (_, n) => {
    n.push(serialNote);
    return int(32);
  },
  NUMERIC: (a, n) => {
    if (!a.length) {
      n.push(note('info', 'UNCONSTRAINED_NUMERIC', 'PostgreSQL numeric without precision stores any precision and scale, up to 131,072 digits before the point and 16,383 after.'));
      return dec(null, null);
    }
    return decimalOf('postgres', a, [null, null], 1000);
  },
  REAL: () => ({ kind: 'float', bits: 32 }),
  'DOUBLE PRECISION': () => ({ kind: 'float', bits: 64 }),
  FLOAT: (a) => ({ kind: 'float', bits: a[0] !== undefined && a[0] <= 24 ? 32 : 64 }),
  BOOLEAN: () => ({ kind: 'bool' }),
  VARCHAR: (a) => {
    const n = a[0];
    if (n !== undefined && (!Number.isFinite(n) || n > POSTGRES_TEXT_MAX)) {
      const label = Number.isFinite(n) ? n.toLocaleString('en-US') : 'MAX';
      throw new ParseError(
        `PostgreSQL VARCHAR length ${label} is outside 1 to ${POSTGRES_TEXT_MAX.toLocaleString('en-US')}. Use TEXT for longer strings.`,
      );
    }
    return str(n ?? null);
  },
  TEXT: () => str(null),
  CHAR: (a) => {
    const n = a[0];
    if (n !== undefined && (!Number.isFinite(n) || n > POSTGRES_TEXT_MAX)) {
      const label = Number.isFinite(n) ? n.toLocaleString('en-US') : 'MAX';
      throw new ParseError(
        `PostgreSQL CHAR length ${label} is outside 1 to ${POSTGRES_TEXT_MAX.toLocaleString('en-US')}. Use TEXT for longer strings.`,
      );
    }
    return str(n ?? 1, true);
  },
  BYTEA: () => bin(null),
  DATE: () => ({ kind: 'date' }),
  TIME: (a) => time(a[0] ?? 6),
  TIMETZ: (a) => time(a[0] ?? 6, true),
  TIMESTAMP: (a) => ts(a[0] ?? 6, 'none'),
  TIMESTAMPTZ: (a) => ts(a[0] ?? 6, 'instant'),
  JSON: () => ({ kind: 'json', flavor: 'json' }),
  JSONB: () => ({ kind: 'json', flavor: 'jsonb' }),
  UUID: () => ({ kind: 'uuid' }),
};
const serialNote = note('info', 'SERIAL', 'SERIAL is an integer with a sequence default; the sequence does not carry over. Use the target platform’s identity or autoincrement column.');
Object.assign(POSTGRES, {
  INT2: POSTGRES.SMALLINT,
  INT: POSTGRES.INTEGER,
  INT4: POSTGRES.INTEGER,
  INT8: POSTGRES.BIGINT,
  SMALLSERIAL: (_: number[], n: Note[]) => (n.push(serialNote), int(16)),
  BIGSERIAL: (_: number[], n: Note[]) => (n.push(serialNote), int(64)),
  DECIMAL: POSTGRES.NUMERIC,
  FLOAT4: POSTGRES.REAL,
  FLOAT8: POSTGRES['DOUBLE PRECISION'],
  BOOL: POSTGRES.BOOLEAN,
  'CHARACTER VARYING': POSTGRES.VARCHAR,
  CHARACTER: POSTGRES.CHAR,
  BPCHAR: POSTGRES.CHAR,
  'TIME WITHOUT TIME ZONE': POSTGRES.TIME,
  'TIME WITH TIME ZONE': POSTGRES.TIMETZ,
  'TIMESTAMP WITHOUT TIME ZONE': POSTGRES.TIMESTAMP,
  'TIMESTAMP WITH TIME ZONE': POSTGRES.TIMESTAMPTZ,
});

const TERADATA: Record<string, Resolver> = {
  BYTEINT: () => int(8),
  SMALLINT: () => int(16),
  INTEGER: () => int(32),
  BIGINT: () => int(64),
  DECIMAL: (a, n) => {
    if (!a.length) n.push(note('info', 'BARE_DECIMAL', 'Teradata DECIMAL without precision is DECIMAL(5,0). (Unverified.)'));
    return decimalOf('teradata', a, [5, 0], 38);
  },
  NUMBER: (a, n) => {
    if (!a.length) {
      n.push(note('info', 'TERADATA_NUMBER', 'Teradata NUMBER without precision is a decimal with up to 38 digits and any scale. (Unverified.)'));
      return dec(null, null);
    }
    return decimalOf('teradata', a, [38, 0], 38);
  },
  FLOAT: () => ({ kind: 'float', bits: 64 }),
  CHAR: (a, n) => (n.push(caseNote(false)), str(a[0] ?? 1, true)),
  VARCHAR: (a, n) => {
    if (a[0] === undefined) throw new ParseError('Teradata VARCHAR needs a length, such as VARCHAR(100).');
    n.push(caseNote(false));
    return str(a[0]);
  },
  'LONG VARCHAR': (_, n) => (n.push(caseNote(false)), str(64000)),
  CLOB: () => str(null),
  BYTE: (a) => bin(a[0] ?? 1, true),
  VARBYTE: (a) => {
    if (a[0] === undefined) throw new ParseError('Teradata VARBYTE needs a length, such as VARBYTE(100).');
    return bin(a[0]);
  },
  BLOB: () => bin(null),
  DATE: () => ({ kind: 'date' }),
  TIME: (a) => time(a[0] ?? 6),
  'TIME WITH TIME ZONE': (a) => time(a[0] ?? 6, true),
  TIMESTAMP: (a) => ts(a[0] ?? 6, 'none'),
  'TIMESTAMP WITH TIME ZONE': (a) => ts(a[0] ?? 6, 'offset'),
  JSON: () => ({ kind: 'json', flavor: 'json' }),
};
Object.assign(TERADATA, {
  INT: TERADATA.INTEGER,
  NUMERIC: TERADATA.DECIMAL,
  DEC: TERADATA.DECIMAL,
  REAL: TERADATA.FLOAT,
  'DOUBLE PRECISION': TERADATA.FLOAT,
  CHARACTER: TERADATA.CHAR,
  'CHARACTER VARYING': TERADATA.VARCHAR,
  'CHAR VARYING': TERADATA.VARCHAR,
  'CHARACTER LARGE OBJECT': TERADATA.CLOB,
  'BINARY LARGE OBJECT': TERADATA.BLOB,
});

const DUCKDB: Record<string, Resolver> = {
  TINYINT: () => int(8),
  SMALLINT: () => int(16),
  INTEGER: () => int(32),
  BIGINT: () => int(64),
  HUGEINT: () => int(128),
  UTINYINT: () => int(8, true),
  USMALLINT: () => int(16, true),
  UINTEGER: () => int(32, true),
  UBIGINT: () => int(64, true),
  UHUGEINT: () => int(128, true),
  DECIMAL: (a, n) => {
    if (!a.length) n.push(note('info', 'BARE_DECIMAL', 'DuckDB DECIMAL without precision is DECIMAL(18,3).'));
    return decimalOf('duckdb', a, [18, 3], 38);
  },
  FLOAT: () => ({ kind: 'float', bits: 32 }),
  DOUBLE: () => ({ kind: 'float', bits: 64 }),
  BOOLEAN: () => ({ kind: 'bool' }),
  VARCHAR: (a) => str(a[0] ?? null),
  BLOB: () => bin(null),
  DATE: () => ({ kind: 'date' }),
  TIME: () => time(6),
  TIMETZ: () => time(6, true),
  TIMESTAMP: () => ts(6, 'none'),
  TIMESTAMP_S: () => ts(0, 'none'),
  TIMESTAMP_MS: () => ts(3, 'none'),
  TIMESTAMP_NS: () => ts(9, 'none'),
  TIMESTAMPTZ: () => ts(6, 'instant'),
  INTERVAL: () => ({ kind: 'interval', fields: 'mixed' }),
  JSON: () => ({ kind: 'json', flavor: 'json' }),
  UUID: () => ({ kind: 'uuid' }),
};
Object.assign(DUCKDB, {
  INT1: DUCKDB.TINYINT,
  INT2: DUCKDB.SMALLINT,
  SHORT: DUCKDB.SMALLINT,
  INT: DUCKDB.INTEGER,
  INT4: DUCKDB.INTEGER,
  SIGNED: DUCKDB.INTEGER,
  INT8: DUCKDB.BIGINT,
  LONG: DUCKDB.BIGINT,
  NUMERIC: DUCKDB.DECIMAL,
  FLOAT4: DUCKDB.FLOAT,
  REAL: DUCKDB.FLOAT,
  FLOAT8: DUCKDB.DOUBLE,
  BOOL: DUCKDB.BOOLEAN,
  LOGICAL: DUCKDB.BOOLEAN,
  CHAR: DUCKDB.VARCHAR,
  BPCHAR: DUCKDB.VARCHAR,
  TEXT: DUCKDB.VARCHAR,
  STRING: DUCKDB.VARCHAR,
  BYTEA: DUCKDB.BLOB,
  BINARY: DUCKDB.BLOB,
  VARBINARY: DUCKDB.BLOB,
  'TIME WITH TIME ZONE': DUCKDB.TIMETZ,
  DATETIME: DUCKDB.TIMESTAMP,
  'TIMESTAMP WITH TIME ZONE': DUCKDB.TIMESTAMPTZ,
});

const RESOLVERS: Record<Platform, Record<string, Resolver>> = {
  snowflake: SNOWFLAKE,
  delta: DELTA,
  bigquery: BIGQUERY,
  postgres: POSTGRES,
  teradata: TERADATA,
  duckdb: DUCKDB,
};

const TIME_MAX: Record<Platform, number> = { snowflake: 9, delta: 9, bigquery: 6, postgres: 6, teradata: 6, duckdb: 9 };

function resolveScalar(platform: Platform, words: string, args: number[], notes: Note[]): TypeSpec {
  if (!words) throw new ParseError('Expected a type name.');
  // INTERVAL is spelt the same way everywhere that has it; its fields decide the kind.
  if (words.startsWith('INTERVAL') && platform !== 'bigquery') {
    const fields = intervalFields(words);
    if (fields) return { kind: 'interval', fields };
  }
  const resolver = RESOLVERS[platform][words];
  if (!resolver) throw new ParseError(`${words} is not a ${PLATFORM_NAMES[platform]} type this tool knows.`);
  const spec = resolver(args, notes);
  if (spec.kind === 'time' || spec.kind === 'timestamp') checkPrecision(spec.precision, TIME_MAX[platform], words);
  if ((spec.kind === 'string' || spec.kind === 'binary') && spec.length === 0) {
    // DuckDB accepts any length and ignores it, so 0 is no limit there.
    if (platform === 'duckdb') return { ...spec, length: null };
    throw new ParseError(`${words}(0) cannot hold any ${spec.kind === 'string' ? 'text' : 'bytes'}. Use a length of at least 1.`);
  }
  return spec;
}

/** Parse one type as `platform` writes it. */
export function parseType(platform: Platform, text: string): { ok: true; parsed: Parsed } | { ok: false; message: string } {
  try {
    const tokens = lex(text);
    if (!tokens.length) return { ok: false, message: 'The type is empty.' };
    const parser = new Parser(tokens, platform);
    const spec = parser.type();
    if (!parser.done()) return { ok: false, message: `Unexpected text after the type.` };
    return { ok: true, parsed: { spec, notes: parser.notes } };
  } catch (e) {
    if (e instanceof ParseError) return { ok: false, message: e.message };
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Target spellings

const DECIMAL_MAX: Record<Platform, number> = { snowflake: 38, delta: 38, bigquery: 76, postgres: 1000, teradata: 38, duckdb: 38 };
const INT_DIGITS = { 8: 3, 16: 5, 32: 10, 64: 19, 128: 39 } as const;
const UINT_DIGITS = { 8: 3, 16: 5, 32: 10, 64: 20, 128: 39 } as const;
/** Fractional-second digits each target keeps. */
const TS_MAX: Record<Platform, number> = { snowflake: 9, delta: 6, bigquery: 6, postgres: 6, teradata: 6, duckdb: 9 };
/** The longest declared text each target allows, in characters, where it has a limit worth checking. */
const TEXT_MAX: Partial<Record<Platform, number>> = { postgres: POSTGRES_TEXT_MAX, teradata: 32_000 };

function decimalSql(target: Platform, p: number, s: number): string {
  switch (target) {
    case 'snowflake':
      return `NUMBER(${p},${s})`;
    case 'postgres':
      return `NUMERIC(${p},${s})`;
    case 'bigquery':
      return s <= 9 && p - s <= 29 ? `NUMERIC(${p},${s})` : `BIGNUMERIC(${p},${s})`;
    default:
      return `DECIMAL(${p},${s})`;
  }
}

/**
 * Digits kept before the point, before any decimal place is given up. With 38 digits in all it leaves
 * 9 decimal places: BigQuery NUMERIC's shape, and the (38,9) suggested for a decimal with no precision.
 */
const WHOLE_DIGITS_KEPT = 29;

/** What a decimal gives up on a narrower target. Every digit lost is named, on either side of the point. */
function tooWide(limit: string, from: { p: number; s: number }, to: { p: number; s: number }): Note {
  const whole = from.p - from.s;
  const wholeKept = to.p - to.s;
  const kept = (n: number, one: string, many: string) => (n === 0 ? [] : [`The ${n} ${n === 1 ? `${one} is` : `${many} are`} kept.`]);
  const said: string[] = [];
  if (to.s < from.s && wholeKept < whole) {
    said.push(`Decimal places go from ${from.s} to ${to.s} and digits before the point from ${whole} to ${wholeKept}: check the longest fraction and the largest value.`);
  } else if (to.s < from.s) {
    said.push(`Decimal places go from ${from.s} to ${to.s}: check the longest fraction.`, ...kept(whole, 'digit before the point', 'digits before the point'));
  } else {
    said.push(...kept(from.s, 'decimal place', 'decimal places'), `Digits before the point go from ${whole} to ${wholeKept}: check the largest value.`);
  }
  return note('precision-check', 'DECIMAL_TOO_WIDE', [limit, ...said].join(' '));
}

function mapDecimal(spec: Extract<TypeSpec, { kind: 'decimal' }>, target: Platform, notes: Note[]): string {
  const max = DECIMAL_MAX[target];
  if (spec.precision === null) {
    if (target === 'postgres') return 'NUMERIC';
    const s = 9;
    const p = target === 'bigquery' ? 38 : max;
    notes.push(note('precision-check', 'UNCONSTRAINED_DECIMAL', `The source decimal has no fixed precision or scale, so ${PLATFORM_NAMES[target]} needs one. ${p} digits with scale ${s} is a starting point: measure the largest value and the longest fraction first.`));
    return decimalSql(target, p, s);
  }
  const from = { p: spec.precision, s: spec.scale ?? 0 };
  const whole = from.p - from.s;
  let { p, s } = from;
  if (target === 'bigquery') {
    if (s > 38 || whole > 38) {
      s = Math.min(s, 38);
      p = Math.min(whole, 38) + s;
      notes.push(tooWide('BigQuery BIGNUMERIC allows 38 digits before the point and 38 decimal places.', from, { p, s }));
    }
  } else if (p > max) {
    // The decimal places come first: a shorter fraction changes ordinary values such as 12.34, while
    // fewer digits before the point affect only numbers that long. The fraction is shortened only as
    // far as it takes to keep WHOLE_DIGITS_KEPT digits before the point, or all of them if there are fewer.
    s = Math.min(s, max - Math.min(whole, WHOLE_DIGITS_KEPT));
    p = max;
    notes.push(tooWide(`${PLATFORM_NAMES[target]} allows ${max} digits; the source allows ${from.p}.`, from, { p, s }));
  }
  if (spec.intAlias && target !== 'snowflake') {
    notes.push(note('info', 'NUMBER_38_0', `If every value fits in 19 digits, ${target === 'bigquery' ? 'INT64' : 'BIGINT'} is smaller and faster; check MAX(ABS(column)) first.`));
  }
  return decimalSql(target, p, s);
}

function mapInt(spec: Extract<TypeSpec, { kind: 'int' }>, target: Platform, notes: Note[]): string {
  const { bits, unsigned } = spec;
  const digits = unsigned ? UINT_DIGITS[bits] : INT_DIGITS[bits];
  if (target === 'duckdb') return unsigned ? { 8: 'UTINYINT', 16: 'USMALLINT', 32: 'UINTEGER', 64: 'UBIGINT', 128: 'UHUGEINT' }[bits] : { 8: 'TINYINT', 16: 'SMALLINT', 32: 'INTEGER', 64: 'BIGINT', 128: 'HUGEINT' }[bits];
  if (target === 'snowflake') {
    if (digits > 38) notes.push(hugeNote(target));
    return `NUMBER(${Math.min(digits, 38)},0)`;
  }
  // The smallest signed type that holds every value; wider unsigned values need a decimal.
  const need = unsigned ? Math.min(bits * 2, 128) : bits;
  if (target === 'bigquery') {
    if (need <= 64) return 'INT64';
    if (digits > 38) notes.push(hugeNote(target));
    return digits <= 29 ? `NUMERIC(${digits},0)` : `BIGNUMERIC(${Math.min(digits, 38)},0)`;
  }
  const names: Partial<Record<number, string>> =
    target === 'delta'
      ? { 8: 'TINYINT', 16: 'SMALLINT', 32: 'INT', 64: 'BIGINT' }
      : target === 'teradata'
        ? { 8: 'BYTEINT', 16: 'SMALLINT', 32: 'INTEGER', 64: 'BIGINT' }
        : { 8: 'SMALLINT', 16: 'SMALLINT', 32: 'INTEGER', 64: 'BIGINT' };
  if (need <= 64) return names[need]!;
  if (target === 'postgres') return `NUMERIC(${digits},0)`;
  if (digits > 38) notes.push(hugeNote(target));
  return `DECIMAL(${Math.min(digits, 38)},0)`;
}

const hugeNote = (target: Platform) =>
  note('precision-check', 'HUGEINT_RANGE', `A 128-bit integer can need 39 digits; ${PLATFORM_NAMES[target]} allows 38. Values from 10^38 up do not fit: check the largest value.`);

function fraction(spec: { precision: number }, target: Platform, notes: Note[], what: string): number {
  const max = TS_MAX[target];
  if (spec.precision > max) {
    const extra = target === 'delta' ? ' Databricks documents TIMESTAMP_NTZ(p) up to 9 digits on recent runtimes; check yours before relying on it.' : '';
    notes.push(note('precision-check', 'FRACTION_TRUNCATED', `${PLATFORM_NAMES[target]} keeps ${max === 6 ? 'microseconds' : `${max} fractional digits`} in a ${what}; the source keeps ${spec.precision} digits. The extra digits are cut off.${extra}`));
    return max;
  }
  return spec.precision;
}

function mapTimestamp(spec: Extract<TypeSpec, { kind: 'timestamp' }>, target: Platform, notes: Note[]): string {
  const p = fraction(spec, target, notes, 'timestamp');
  if (spec.tz === 'offset' && !(target === 'snowflake' || target === 'teradata')) {
    notes.push(note('behavior-diff', 'OFFSET_DROPPED', `${PLATFORM_NAMES[target]} stores the point in time but not the offset each value was written with. Keep the offset in its own column if it matters.`));
  }
  if (spec.tz === 'none') {
    switch (target) {
      case 'snowflake':
        return `TIMESTAMP_NTZ(${p})`;
      case 'delta':
        notes.push(note('info', 'NTZ_FEATURE', 'TIMESTAMP_NTZ needs the Delta timestampNtz table feature. A new table gets it automatically; adding the column to an existing table needs ALTER TABLE … SET TBLPROPERTIES (\'delta.feature.timestampNtz\' = \'supported\'), which older readers cannot read.'));
        return 'TIMESTAMP_NTZ';
      case 'bigquery':
        return 'DATETIME';
      case 'postgres':
        return `TIMESTAMP(${p}) WITHOUT TIME ZONE`;
      case 'teradata':
        return `TIMESTAMP(${p})`;
      case 'duckdb':
        return p > 6 ? 'TIMESTAMP_NS' : 'TIMESTAMP';
    }
  }
  switch (target) {
    case 'snowflake':
      // SQL-07 writes TIMESTAMP_TZ for an instant too; it keeps the offset of the session that loads it.
      if (spec.tz === 'instant') notes.push(note('info', 'TZ_OR_LTZ', 'TIMESTAMP_TZ keeps the offset of the session that loads each value. TIMESTAMP_LTZ is the alternative: it stores UTC and shows each reader their own session time zone.'));
      return `TIMESTAMP_TZ(${p})`;
    case 'delta':
      return 'TIMESTAMP';
    case 'bigquery':
      return 'TIMESTAMP';
    case 'postgres':
      return `TIMESTAMP(${p}) WITH TIME ZONE`;
    case 'teradata':
      return `TIMESTAMP(${p}) WITH TIME ZONE`;
    case 'duckdb':
      if (spec.precision > 6) {
        notes.push(note('precision-check', 'FRACTION_TRUNCATED', 'DuckDB TIMESTAMPTZ keeps microseconds; the source keeps more digits. The extra digits are cut off.'));
      }
      return 'TIMESTAMPTZ';
  }
}

function mapString(spec: Extract<TypeSpec, { kind: 'string' }>, target: Platform, notes: Note[]): string {
  const { length, fixed } = spec;
  const max = TEXT_MAX[target];
  if (fixed && !(target === 'postgres' || target === 'teradata')) {
    notes.push(note('behavior-diff', 'CHAR_PADDING', `The source CHAR pads values with blanks to the full length. ${PLATFORM_NAMES[target]} ${target === 'snowflake' ? 'VARCHAR' : 'text'} does not pad, so trailing blanks can differ and = can stop matching. Trim on load if they do not matter.`));
  }
  switch (target) {
    case 'snowflake':
      return length === null ? 'VARCHAR' : `VARCHAR(${length})`;
    case 'delta':
      if (length !== null) notes.push(note('info', 'LENGTH_NOT_KEPT', 'STRING has no length limit. Databricks VARCHAR(n) would check the length on write.'));
      return 'STRING';
    case 'bigquery':
      return length === null ? 'STRING' : `STRING(${length})`;
    case 'postgres':
      notes.push(note('info', 'NUL_CHARACTER', 'PostgreSQL text types cannot store the NUL character (code zero). Strip it on load if the source has any.'));
      if (fixed) return `CHAR(${length})`;
      if (length === null) return 'TEXT';
      if (length > max!) {
        notes.push(note('precision-check', 'TEXT_TOO_LONG', `PostgreSQL VARCHAR allows ${max!.toLocaleString('en-US')} characters; TEXT has no declared limit.`));
        return 'TEXT';
      }
      return `VARCHAR(${length})`;
    case 'teradata': {
      if (length === null) {
        notes.push(note('precision-check', 'TEXT_WIDTH', `Teradata needs a width. ${TERADATA_TEXT_WIDTH} is a starting point, as in Schema to DDL: measure the longest value, or use CLOB for long text.`));
        return `VARCHAR(${TERADATA_TEXT_WIDTH}) CHARACTER SET UNICODE`;
      }
      if (length > max!) {
        notes.push(note('precision-check', 'TEXT_TOO_LONG', `Teradata UNICODE VARCHAR allows ${max!.toLocaleString('en-US')} characters (unverified); longer text needs CLOB, which cannot be compared or indexed like VARCHAR.`));
        return 'CLOB CHARACTER SET UNICODE';
      }
      return `${fixed ? 'CHAR' : 'VARCHAR'}(${length}) CHARACTER SET UNICODE`;
    }
    case 'duckdb':
      return 'VARCHAR';
  }
}

function mapBinary(spec: Extract<TypeSpec, { kind: 'binary' }>, target: Platform, notes: Note[]): string {
  const { length } = spec;
  switch (target) {
    case 'snowflake':
      return length === null ? 'BINARY' : `BINARY(${length})`;
    case 'delta':
      return 'BINARY';
    case 'bigquery':
      return length === null ? 'BYTES' : `BYTES(${length})`;
    case 'postgres':
      return 'BYTEA';
    case 'teradata':
      if (length === null || length > 64_000) {
        notes.push(note('precision-check', 'BINARY_WIDTH', 'Teradata VARBYTE allows 64,000 bytes (unverified) and needs a width; use BLOB for larger values.'));
        return length === null ? 'VARBYTE(64000)' : 'BLOB';
      }
      return spec.fixed ? `BYTE(${length})` : `VARBYTE(${length})`;
    case 'duckdb':
      return 'BLOB';
  }
}

function mapInterval(spec: Extract<TypeSpec, { kind: 'interval' }>, target: Platform, notes: Note[]): string {
  const { fields } = spec;
  if (target === 'postgres' || target === 'duckdb' || target === 'bigquery') {
    if (target === 'bigquery') notes.push(note('info', 'BQ_INTERVAL_PREVIEW', 'The BigQuery INTERVAL type is marked Preview in its documentation.'));
    return 'INTERVAL';
  }
  if (fields === 'mixed') {
    notes.push(note('behavior-diff', 'INTERVAL_FIELDS', `The source interval mixes months with days and seconds. ${PLATFORM_NAMES[target]} keeps year-month and day-time intervals apart, and a month has no fixed length in days. Split it into two columns, or store a number of seconds.`));
  }
  const ym = fields === 'year-month';
  switch (target) {
    case 'snowflake':
    case 'delta':
      return ym ? 'INTERVAL YEAR TO MONTH' : 'INTERVAL DAY TO SECOND';
    case 'teradata':
      notes.push(note('precision-check', 'INTERVAL_LEADING', 'Teradata interval leading fields default to 2 digits (99 days or 99 years); this uses the maximum, 4. (Unverified.)'));
      return ym ? 'INTERVAL YEAR(4) TO MONTH' : 'INTERVAL DAY(4) TO SECOND(6)';
  }
}

function mapJson(spec: Extract<TypeSpec, { kind: 'json' }>, target: Platform, notes: Note[]): string {
  switch (target) {
    case 'snowflake':
      return 'VARIANT';
    case 'delta':
      notes.push(note('info', 'VARIANT_FEATURE', 'Databricks VARIANT needs Runtime 15.3 or later (15.4 LTS to read and write Delta tables with it) and the variantType table feature, which older readers cannot read. STRING holding JSON text works everywhere.'));
      return 'VARIANT';
    case 'bigquery':
      return 'JSON';
    case 'postgres':
      if (spec.flavor !== 'jsonb') notes.push(note('info', 'JSONB', 'JSONB stores parsed JSON: it drops duplicate keys and whitespace and does not keep key order. Use JSON to keep the text as written.'));
      return 'JSONB';
    case 'teradata':
      return 'JSON CHARACTER SET UNICODE';
    case 'duckdb':
      return 'JSON';
  }
}

/** The target spelling of `spec`; pitfalls go to `notes`. */
function render(spec: TypeSpec, target: Platform, notes: Note[]): string {
  switch (spec.kind) {
    case 'int':
      return mapInt(spec, target, notes);
    case 'decimal':
      return mapDecimal(spec, target, notes);
    case 'float':
      if (spec.bits === 32 && (target === 'snowflake' || target === 'teradata' || target === 'bigquery')) {
        notes.push(note('info', 'FLOAT_WIDENED', `${PLATFORM_NAMES[target]} has only 64-bit floats, so 32-bit values widen without loss, but they can print with more digits.`));
      }
      if (target === 'snowflake') return 'FLOAT';
      if (target === 'teradata') return 'FLOAT';
      if (target === 'bigquery') return 'FLOAT64';
      if (target === 'postgres') return spec.bits === 32 ? 'REAL' : 'DOUBLE PRECISION';
      return spec.bits === 32 ? 'FLOAT' : 'DOUBLE';
    case 'bool':
      if (target === 'teradata') {
        notes.push(note('unsupported', 'NO_BOOLEAN', 'Teradata has no BOOLEAN type. BYTEINT holding 0 or 1, with a CHECK constraint, is the usual stand-in.'));
        return 'BYTEINT';
      }
      return target === 'bigquery' ? 'BOOL' : 'BOOLEAN';
    case 'string':
      return mapString(spec, target, notes);
    case 'binary':
      return mapBinary(spec, target, notes);
    case 'date':
      return 'DATE';
    case 'time': {
      if (target === 'delta') notes.push(note('info', 'DELTA_TIME', 'Databricks TIME is a recent type; check that your runtime and Delta readers support it. STRING is the older stand-in.'));
      const p = fraction(spec, target, notes, 'time');
      if (spec.tz) {
        if (target === 'postgres') return `TIME(${p}) WITH TIME ZONE`;
        if (target === 'teradata') return `TIME(${p}) WITH TIME ZONE`;
        if (target === 'duckdb') return 'TIMETZ';
        notes.push(note('behavior-diff', 'TIME_OFFSET_DROPPED', `${PLATFORM_NAMES[target]} TIME has no time zone, so the offset is dropped.`));
      }
      if (target === 'bigquery' || target === 'duckdb' || target === 'delta') return 'TIME';
      return `TIME(${p})`;
    }
    case 'timestamp':
      return mapTimestamp(spec, target, notes);
    case 'interval':
      return mapInterval(spec, target, notes);
    case 'json':
      return mapJson(spec, target, notes);
    case 'uuid':
      if (target === 'postgres' || target === 'duckdb') return 'UUID';
      if (target === 'teradata') return 'CHAR(36) CHARACTER SET LATIN';
      if (target === 'snowflake') return 'VARCHAR(36)';
      return 'STRING';
    case 'array':
      return renderArray(spec, target, notes);
    case 'struct':
      return renderStruct(spec, target, notes);
    case 'map':
      return renderMap(spec, target, notes);
  }
}

const NESTED_AS_JSON: Partial<Record<Platform, string>> = { teradata: 'JSON CHARACTER SET UNICODE' };

function renderArray(spec: Extract<TypeSpec, { kind: 'array' }>, target: Platform, notes: Note[]): string {
  if (target === 'teradata') {
    notes.push(note('behavior-diff', 'NESTED_AS_JSON', 'Teradata has no anonymous ARRAY, STRUCT or MAP column type, so nested values become JSON text, as in Schema to DDL. Serialize them to JSON when you load the data.'));
    return NESTED_AS_JSON.teradata!;
  }
  if (target === 'snowflake') {
    notes.push(semiNote);
    render(spec.element, target, notes);
    return 'ARRAY';
  }
  if (target === 'bigquery' && spec.element.kind === 'array') {
    notes.push(note('unsupported', 'ARRAY_OF_ARRAY', 'BigQuery does not allow an ARRAY of ARRAY. Wrap the inner array in a STRUCT: ARRAY<STRUCT<inner ARRAY<…>>>.'));
    return `ARRAY<STRUCT<inner ${render(spec.element, target, notes)}>>`;
  }
  const inner = render(spec.element, target, notes);
  if (target === 'postgres' && (spec.element.kind === 'struct' || spec.element.kind === 'map')) {
    notes.push(note('behavior-diff', 'NESTED_AS_JSONB', 'PostgreSQL has no anonymous STRUCT or MAP, so an array of them becomes JSONB.'));
    return 'JSONB';
  }
  return target === 'postgres' || target === 'duckdb' ? `${inner}[]` : `ARRAY<${inner}>`;
}

const semiNote = note('behavior-diff', 'SEMI_STRUCTURED', 'Snowflake ARRAY and OBJECT hold VARIANT values: element and field types are not checked on load, and reads need casts (col:field::type). Structured types such as ARRAY(INT) or OBJECT(a INT) check them, where your account supports them.');

function renderStruct(spec: Extract<TypeSpec, { kind: 'struct' }>, target: Platform, notes: Note[]): string {
  if (target === 'teradata') return renderArray({ kind: 'array', element: spec }, target, notes);
  if (target === 'snowflake') {
    notes.push(semiNote);
    for (const f of spec.fields) render(f.type, target, notes);
    return 'OBJECT';
  }
  if (target === 'postgres') {
    for (const f of spec.fields) render(f.type, target, []);
    notes.push(note('behavior-diff', 'STRUCT_AS_JSONB', 'PostgreSQL has no anonymous STRUCT. JSONB holds it without field types; a composite type (CREATE TYPE … AS (…)) keeps them.'));
    return 'JSONB';
  }
  const fields = spec.fields.map((f) => {
    const t = render(f.type, target, notes);
    const name = /^[A-Za-z_][A-Za-z0-9_]*$/.test(f.name) ? f.name : target === 'duckdb' ? `"${f.name.replace(/"/g, '""')}"` : `\`${f.name.replace(/`/g, '``')}\``;
    return target === 'delta' ? `${name}: ${t}` : `${name} ${t}`;
  });
  return target === 'duckdb' ? `STRUCT(${fields.join(', ')})` : `STRUCT<${fields.join(', ')}>`;
}

function renderMap(spec: Extract<TypeSpec, { kind: 'map' }>, target: Platform, notes: Note[]): string {
  if (target === 'teradata') return renderArray({ kind: 'array', element: spec }, target, notes);
  if (target === 'snowflake') {
    notes.push(semiNote);
    if (spec.key.kind !== 'string') notes.push(note('behavior-diff', 'MAP_KEYS_AS_TEXT', 'OBJECT keys are text, so non-text map keys become strings.'));
    render(spec.value, target, notes);
    return 'OBJECT';
  }
  if (target === 'postgres') {
    notes.push(note('behavior-diff', 'MAP_AS_JSONB', 'PostgreSQL has no MAP. JSONB holds it with text keys; non-text keys become strings.'));
    return 'JSONB';
  }
  const key = render(spec.key, target, notes);
  const value = render(spec.value, target, notes);
  if (target === 'bigquery') {
    notes.push(note('behavior-diff', 'MAP_AS_ARRAY', 'BigQuery has no MAP. ARRAY<STRUCT<key, value>> holds it, but nothing keeps keys unique and lookups need UNNEST.'));
    return `ARRAY<STRUCT<key ${key}, value ${value}>>`;
  }
  return target === 'duckdb' ? `MAP(${key}, ${value})` : `MAP<${key}, ${value}>`;
}

/** Notes about leaving the source platform, whatever the target. */
function crossNotes(spec: TypeSpec, source: Platform, target: Platform, notes: Note[]) {
  if (source === target) return;
  if (spec.kind === 'decimal' && source === 'postgres' && target !== 'postgres') {
    notes.push(note('info', 'NUMERIC_SPECIALS', 'PostgreSQL numeric can hold NaN (and Infinity, when unconstrained); the target decimal cannot. Check for them before loading.'));
  }
}

/** Map one parsed type to `target`. Source notes come first. */
export function mapSpec(parsed: Parsed, source: Platform, target: Platform): Mapped {
  const notes: Note[] = [];
  const sql = render(parsed.spec, target, notes);
  crossNotes(parsed.spec, source, target, notes);
  const all = dedupe([...parsed.notes.filter((n) => source !== target || n.level === 'info'), ...notes]);
  // Case-insensitive Teradata text matters only when the data leaves Teradata.
  const kept = source === target ? all.filter((n) => n.code !== 'CASE_INSENSITIVE') : all;
  return { sql, rating: worst(kept), notes: kept };
}

function dedupe(notes: Note[]): Note[] {
  const seen = new Set<string>();
  return notes.filter((n) => (seen.has(n.code) ? false : (seen.add(n.code), true)));
}

// ---------------------------------------------------------------------------
// Converter: a list of types, or of "column TYPE" lines

export interface MapperInput {
  /** One type per line, or `column_name TYPE`, as in a CREATE TABLE column list. */
  types: string;
}

export interface MapperOptions {
  source: Platform;
  target: Platform;
}

export interface MappedLine {
  line: number;
  column: string | null;
  sourceType: string;
  ok: boolean;
  /** Set when ok. */
  sql: string;
  rating: Rating | null;
  notes: Note[];
  /** Set when not ok. */
  error: string;
}

export interface MapperOutput {
  source: Platform;
  target: Platform;
  lines: MappedLine[];
  counts: Record<Rating, number>;
  failed: number;
  /** The mapped column list, ready to paste into a CREATE TABLE. */
  columnList: string;
}

/** Leading CREATE TABLE text, brackets and trailing clauses that are not part of a column type. */
function cleanLine(raw: string): string {
  let s = raw.replace(/--.*$/, '').trim();
  s = s.replace(/,\s*$/, '').trim();
  s = s.replace(/\s+(DEFAULT|COMMENT|OPTIONS|COLLATE|PRIMARY\s+KEY|REFERENCES|CHECK|GENERATED|IDENTITY|AUTOINCREMENT|FORMAT|TITLE|COMPRESS)\b.*$/i, '');
  s = s.replace(/\s+NOT\s+NULL\s*$/i, '').replace(/\s+NULL\s*$/i, '');
  return s.trim();
}

const SKIP_LINE =
  /^(?:\)|\(|;|(?:CREATE|CONSTRAINT|UNIQUE|PRIMARY\s+KEY|FOREIGN\s+KEY|(?:UNIQUE\s+)?PRIMARY\s+INDEX)\b|(?:PARTITION(?:ED)?|CLUSTER(?:ED)?)\s+BY\b|LOCATION\s+'|TBLPROPERTIES\s*\(|WITH\s*\(|USING\s+\w+\s*;?$)/i;

/**
 * Table-level clauses that start a line of their own: a bare CHECK constraint, BigQuery OPTIONS,
 * a table COMMENT (or a COMMENT ON statement) and a PostgreSQL or Oracle-style TABLESPACE.
 * They are skipped only when the line does not read as a column, so a column named `comment` or
 * `options` still maps.
 */
const CLAUSE_LINE = /^(?:CHECK\s*\(|OPTIONS\s*\(|COMMENT\s*(?:=\s*)?'|COMMENT\s+ON\s|(?:USING\s+INDEX\s+)?TABLESPACE\s+\S+\s*;?$)/i;

export function parseLine(platform: Platform, raw: string): { column: string | null; quoted: boolean; type: string; parsed: ReturnType<typeof parseType> } {
  const text = cleanLine(raw);
  const whole = parseType(platform, text);
  if (whole.ok) return { column: null, quoted: false, type: text, parsed: whole };
  // "name TYPE" or "name: TYPE": the first word (or quoted name) is the column.
  const m = /^("(?:[^"]|"")+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s*:?\s+(\S.*)$/.exec(text);
  if (!m) return { column: null, quoted: false, type: text, parsed: whole };
  return { column: unquote(m[1]!), quoted: /^["`[]/.test(m[1]!), type: m[2]!, parsed: parseType(platform, m[2]!) };
}

// Splitting the input into columns (#128). A column ends at a comma outside brackets, quotes and
// comments, so a CREATE TABLE maps the same wherever its line breaks fall.

interface Entry {
  line: number;
  text: string;
}

const countNewlines = (s: string) => s.split('\n').length - 1;

/** The end of the quoted text or comment that starts at `i`, or null when neither does. */
function skipAt(text: string, i: number, source: Platform): { end: number; comment: boolean } | null {
  const c = text[i];
  if (c === '-' && text[i + 1] === '-') {
    const end = text.indexOf('\n', i);
    return { end: end < 0 ? text.length : end, comment: true };
  }
  if (c === '/' && text[i + 1] === '*') {
    const end = text.indexOf('*/', i + 2);
    return end < 0 ? null : { end: end + 2, comment: true };
  }
  if (c !== "'" && c !== '"' && c !== '`') return null;
  const backslash = c === "'" ? source === 'snowflake' || source === 'bigquery' || source === 'delta' : c === '"' && (source === 'bigquery' || source === 'delta');
  // A quote counts only when it closes on the same line, so a stray one cannot swallow the columns after it.
  for (let j = i + 1; j < text.length && text[j] !== '\n'; j++) {
    if (backslash && text[j] === '\\' && text[j + 1] !== '\n') j++;
    else if (text[j] === c) {
      if (text[j + 1] !== c) return { end: j + 1, comment: false };
      j++;
    }
  }
  return null;
}

/**
 * Splits a column list at its top-level commas. Each column is a list of parts, one per line it
 * spans outside brackets. With `closes`, stops at the bracket or semicolon that ends the list.
 */
function splitColumns(text: string, start: number, firstLine: number, source: Platform, closes: boolean): { columns: Entry[][]; end: number; line: number } {
  const columns: Entry[][] = [];
  const open: string[] = [];
  let parts: Entry[] = [];
  let current = '';
  let currentLine = firstLine;
  let line = firstLine;
  let i = start;
  const endPart = () => {
    if (current.trim()) parts.push({ line: currentLine, text: current.trim() });
    current = '';
  };
  const endColumn = () => {
    endPart();
    if (parts.length) columns.push(parts);
    parts = [];
  };
  const add = (s: string) => {
    if (!current.trim() && s.trim()) currentLine = line;
    current += s;
  };
  while (i < text.length) {
    const skip = skipAt(text, i, source);
    if (skip) {
      const s = text.slice(i, skip.end);
      add(skip.comment ? ' ' : s);
      line += countNewlines(s);
      i = skip.end;
      continue;
    }
    const c = text[i]!;
    i++;
    if (c === '\n') {
      if (open.length) add(' ');
      else endPart();
      line++;
      // The list was never closed, and another table starts here.
      if (closes && !open.length && columnListStart(text, i + /^\s*/.exec(text.slice(i))![0].length, source) >= 0) break;
      continue;
    }
    if (!open.length) {
      if (c === ',') {
        endColumn();
        continue;
      }
      if (closes && (c === ')' || c === ';')) {
        endColumn();
        return { columns, end: i, line };
      }
    }
    if (c === '(' || c === '[') open.push(c);
    // Only a type's own angle brackets count: `<` in a CHECK or DEFAULT is a comparison.
    else if (c === '<' && /\b(?:ARRAY|STRUCT|MAP)\s*$/i.test(current)) open.push(c);
    else if (c === '>' && open.at(-1) === '<') open.pop();
    else if (c === ')' && open.includes('(')) open.length = open.lastIndexOf('(');
    else if (c === ']' && open.includes('[')) open.length = open.lastIndexOf('[');
    add(c);
  }
  endColumn();
  return { columns, end: i, line };
}

/**
 * One entry per column, from the lines it spans. A comma can be missing between two lines that each
 * read as a column: they stay two columns. Parts that make no type together are reported one by one.
 */
function joinParts(parts: Entry[], source: Platform): Entry[] {
  const out: Entry[] = [];
  let group: Entry[] = [];
  const joined = () => group.map((p) => p.text).join(' ');
  const reads = (text: string) => parseLine(source, text).parsed.ok;
  const isClause = () => SKIP_LINE.test(joined()) || CLAUSE_LINE.test(joined());
  const flush = () => {
    if (group.length > 1 && !isClause() && !reads(joined())) out.push(...group);
    else if (group.length) out.push({ line: group[0]!.line, text: joined() });
    group = [];
  };
  for (const part of parts) {
    const own = parseLine(source, part.text);
    if (group.length && own.parsed.ok && own.column !== null && (isClause() || reads(joined()))) flush();
    group.push(part);
  }
  flush();
  return out;
}

const CREATE_TABLE = /CREATE\s+(?:OR\s+REPLACE\s+)?(?:[A-Z]+\s+){0,4}?TABLE\b/iy;

/** Where the column list of the CREATE TABLE at `i` starts, or -1 when there is no such list. */
function columnListStart(text: string, i: number, source: Platform): number {
  CREATE_TABLE.lastIndex = i;
  const match = CREATE_TABLE.exec(text);
  if (!match) return -1;
  let header = '';
  for (let j = i + match[0].length; j < text.length; ) {
    const skip = skipAt(text, j, source);
    if (skip) {
      header += ' x ';
      j = skip.end;
      continue;
    }
    if (text[j] === ';') return -1;
    // CREATE TABLE … AS SELECT, LIKE, CLONE and PARTITION OF have no column list here.
    if (text[j] === '(') {
      if (/\s(?:AS|LIKE|CLONE|PARTITION\s+OF)\s/i.test(`${header} `)) return -1;
      // A pasted fragment can lack the opening bracket: then this one belongs to a type, such as NUMERIC(12,2).
      const inColumn = header.split('\n').slice(1).some((l) => {
        const own = parseLine(source, l.trim());
        return own.parsed.ok && own.column !== null;
      });
      return inColumn ? -1 : j + 1;
    }
    header += text[j]!;
    j++;
  }
  return -1;
}

/** The columns and types in the input: every CREATE TABLE column list, and any other line as it stands. */
function readEntries(text: string, source: Platform): Entry[] {
  const out: Entry[] = [];
  let i = 0;
  let line = 1;
  let first = true;
  const moveTo = (end: number) => {
    line += countNewlines(text.slice(i, end));
    i = end;
  };
  /** The end of the line or statement at `from`, past any brackets and quotes it opens. */
  const statementEnd = (from: number) => {
    let depth = 0;
    let j = from;
    while (j < text.length) {
      const skip = skipAt(text, j, source);
      if (skip) {
        j = skip.end;
        continue;
      }
      const c = text[j]!;
      if (c === '(') depth++;
      else if (c === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0 && (c === '\n' || c === ';')) return j;
      j++;
    }
    return depth === 0 ? j : -1;
  };
  while (i < text.length) {
    const c = text[i]!;
    if (/\s/.test(c) || c === ';') {
      moveTo(i + 1);
      continue;
    }
    const skip = skipAt(text, i, source);
    if (skip?.comment) {
      moveTo(skip.end);
      continue;
    }
    // A pasted column list can also start at its bracket, without the CREATE TABLE before it.
    const start = first && c === '(' ? i + 1 : columnListStart(text, i, source);
    first = false;
    if (start >= 0) {
      moveTo(start);
      const list = splitColumns(text, i, line, source, true);
      for (const parts of list.columns) out.push(...joinParts(parts, source));
      const closedByBracket = text[list.end - 1] === ')';
      i = list.end;
      line = list.line;
      // Table options on the same line as the closing bracket are not columns.
      if (closedByBracket) {
        const end = statementEnd(i);
        if (end >= 0) moveTo(end);
      }
      continue;
    }
    const newline = text.indexOf('\n', i);
    const lineEnd = newline < 0 ? text.length : newline;
    const clauseEnd = SKIP_LINE.test(text.slice(i, lineEnd)) ? statementEnd(i) : -1;
    if (clauseEnd >= 0) {
      moveTo(clauseEnd);
      continue;
    }
    const raw = text.slice(i, lineEnd);
    if (CLAUSE_LINE.test(raw)) out.push({ line, text: raw.trim() });
    else for (const parts of splitColumns(raw, 0, line, source, false).columns) out.push(...parts);
    moveTo(lineEnd);
  }
  return out;
}

const unquote = (name: string) =>
  name.startsWith('"') ? name.slice(1, -1).replace(/""/g, '"') : name.startsWith('`') || name.startsWith('[') ? name.slice(1, -1) : name;

/**
 * Words that need quoting as a column name on at least one platform. Not every platform's full
 * list: the common ANSI reserved words plus the ones Snowflake, BigQuery, Databricks, PostgreSQL,
 * Teradata and DuckDB reserve that show up as column names (date, order, user, year…).
 */
const RESERVED = new Set(
  (
    'all alter and any array as asc between both by case cast check collate column constraint create cross current current_date ' +
    'current_time current_timestamp current_user date day default delete desc distinct do drop else end except exists extract false ' +
    'fetch for foreign from full grant group having hour ilike in inner insert intersect interval into is join lateral leading left ' +
    'like limit localtime localtimestamp minute month natural not null of offset on only or order outer over partition primary ' +
    'qualify range references regexp right rlike row rows sample second select session_user set some table tablesample then time ' +
    'timestamp title to trailing true union unique unnest update user using values when where window with year'
  ).split(' '),
);

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function caseSensitive(platform: Platform): boolean {
  return platform === 'postgres' || platform === 'snowflake';
}

function fold(name: string, platform: Platform): string {
  if (platform === 'snowflake') return name.toUpperCase();
  if (platform === 'postgres') return name.toLowerCase();
  return name;
}

function doubleQuote(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"';
}

/** Quote explicit case that would be lost in the source, plus mixed and non-plain names. */
export function quoteColumn(name: string, sourceQuoted: boolean, target: Platform, source?: Platform): string {
  const mixed = /[a-z]/.test(name) && /[A-Z]/.test(name);
  const significant = source && caseSensitive(target) && fold(name, source) !== name;
  if (PLAIN_NAME.test(name) && !RESERVED.has(name.toLowerCase()) && !(sourceQuoted && (mixed || significant))) return name;
  const written = sourceQuoted ? name : fold(name, target);
  if (target === 'bigquery') return `\`${written.replace(/[\\`]/g, '\\$&')}\``;
  if (target === 'delta') return `\`${written.replace(/`/g, '``')}\``;
  return doubleQuote(written);
}

/** Resolve the whole list, including placeholders for bare types, before enabling Copy. */
function renderColumns(lines: MappedLine[], quoted: Set<MappedLine>, source: Platform, target: Platform, diagnostics: Diagnostic[]): string {
  const columns = lines.map((line, index) => {
    const name = line.column || `column_${index + 1}`;
    const explicit = quoted.has(line);
    const written = quoteColumn(name, explicit, target, source);
    const original = explicit ? name : fold(name, source);
    // An unquoted reserved word is already quoted in the target's folded case.
    const key = caseSensitive(target)
      ? explicit && written !== name ? name : fold(name, target)
      : name.toLowerCase();
    return { original, written, key, sql: line.sql };
  });

  // Opposite folding rules can turn two distinct columns into one. Restore both
  // source spellings only for colliding groups, then check the final names again.
  if (caseSensitive(source) && caseSensitive(target) && source !== target) {
    const keys = new Set<string>();
    const clashes = new Set<string>();
    for (const { key } of columns) {
      if (keys.has(key)) clashes.add(key);
      keys.add(key);
    }
    for (const column of columns) {
      if (clashes.has(column.key)) {
        column.written = doubleQuote(column.original);
        column.key = column.original;
      }
    }
  }

  const first = new Map<string, number>();
  const conflicts: string[] = [];
  columns.forEach(({ key, written }, index) => {
    const prior = first.get(key);
    if (prior === undefined) first.set(key, index);
    else conflicts.push(`${prior + 1} (${columns[prior]!.written}) and ${index + 1} (${written})`);
  });
  if (conflicts.length) diagnostics.push({
    level: 'warning', code: 'COLUMN_NAME_COLLISION',
    message: `Column names conflict for ${PLATFORM_NAMES[target]} at positions ${conflicts.join('; ')}. Rename one column in each pair before copying.`,
  });
  return columns.map(c => `${c.written} ${c.sql}`).join(',\n');
}

export function mapTypes(input: MapperInput, options: MapperOptions): ToolResult<MapperOutput> {
  const diagnostics: Diagnostic[] = [];
  const { source, target } = options;
  if (new TextEncoder().encode(input.types).length > MAX_INPUT_BYTES) {
    return { ok: false, diagnostics: [{ level: 'error', code: 'INPUT_TOO_LARGE', message: `The type list is over ${MAX_INPUT_BYTES / 1024} KiB.` }] };
  }
  const lines: MappedLine[] = [];
  const quotedNames = new Set<MappedLine>();
  let truncated = false;
  readEntries(input.types.replace(/\r\n?/g, '\n'), source).forEach(({ line: lineNumber, text: trimmed }) => {
    if (SKIP_LINE.test(trimmed)) return;
    if (lines.length >= MAX_LINES) {
      truncated = true;
      return;
    }
    const { column, quoted, type, parsed } = parseLine(source, trimmed);
    if (!type) return;
    if (!parsed.ok) {
      if (CLAUSE_LINE.test(trimmed)) return;
      lines.push({ line: lineNumber, column, sourceType: type, ok: false, sql: '', rating: null, notes: [], error: parsed.message });
      return;
    }
    const m = mapSpec(parsed.parsed, source, target);
    const line: MappedLine = { line: lineNumber, column, sourceType: type, ok: true, sql: m.sql, rating: m.rating, notes: m.notes, error: '' };
    if (quoted) quotedNames.add(line);
    lines.push(line);
  });
  if (truncated) {
    diagnostics.push({ level: 'warning', code: 'TOO_MANY_LINES', message: `Only the first ${MAX_LINES} types are mapped.` });
  }
  if (!lines.length) {
    return { ok: false, diagnostics: [{ level: 'error', code: 'NO_TYPES', message: 'Enter at least one type, one per line, such as NUMBER(12,2) or amount NUMBER(12,2).' }] };
  }
  const counts = { exact: 0, 'precision-check': 0, 'behavior-diff': 0, unsupported: 0 } as Record<Rating, number>;
  let failed = 0;
  for (const l of lines) {
    if (l.rating) counts[l.rating]++;
    else failed++;
  }
  if (failed) diagnostics.push({ level: 'warning', code: 'UNREADABLE_TYPES', message: `${failed} ${failed === 1 ? 'line was' : 'lines were'} not read as a ${PLATFORM_NAMES[source]} type.` });
  const named = lines.filter((l) => l.ok);
  const columnList = renderColumns(named, quotedNames, source, target, diagnostics);
  return { ok: true, output: { source, target, lines, counts, failed, columnList }, diagnostics };
}

// ---------------------------------------------------------------------------
// Reference matrix

export type ConceptGroup = 'Integers' | 'Decimals' | 'Floating point' | 'Boolean' | 'Text and binary' | 'Date and time' | 'Intervals' | 'Semi-structured' | 'Other';

export interface Concept {
  id: string;
  group: ConceptGroup;
  label: string;
  spec: TypeSpec;
}

export const CONCEPTS: readonly Concept[] = [
  { id: 'int8', group: 'Integers', label: '8-bit integer', spec: int(8) },
  { id: 'int16', group: 'Integers', label: '16-bit integer', spec: int(16) },
  { id: 'int32', group: 'Integers', label: '32-bit integer', spec: int(32) },
  { id: 'int64', group: 'Integers', label: '64-bit integer', spec: int(64) },
  { id: 'uint64', group: 'Integers', label: 'Unsigned 64-bit integer', spec: int(64, true) },
  { id: 'int128', group: 'Integers', label: '128-bit integer', spec: int(128) },
  { id: 'dec-12-2', group: 'Decimals', label: 'Decimal(12,2), money', spec: dec(12, 2) },
  { id: 'dec-38-0', group: 'Decimals', label: 'Decimal(38,0)', spec: dec(38, 0) },
  { id: 'dec-38-10', group: 'Decimals', label: 'Decimal(38,10)', spec: dec(38, 10) },
  { id: 'dec-any', group: 'Decimals', label: 'Decimal, no fixed precision', spec: dec(null, null) },
  { id: 'float32', group: 'Floating point', label: '32-bit float', spec: { kind: 'float', bits: 32 } },
  { id: 'float64', group: 'Floating point', label: '64-bit float', spec: { kind: 'float', bits: 64 } },
  { id: 'bool', group: 'Boolean', label: 'Boolean', spec: { kind: 'bool' } },
  { id: 'text', group: 'Text and binary', label: 'Text, no length', spec: str(null) },
  { id: 'varchar-100', group: 'Text and binary', label: 'Text, up to 100 characters', spec: str(100) },
  { id: 'char-2', group: 'Text and binary', label: 'Fixed CHAR(2), blank-padded', spec: str(2, true) },
  { id: 'binary', group: 'Text and binary', label: 'Binary', spec: bin(null) },
  { id: 'uuid', group: 'Text and binary', label: 'UUID', spec: { kind: 'uuid' } },
  { id: 'date', group: 'Date and time', label: 'Date', spec: { kind: 'date' } },
  { id: 'time', group: 'Date and time', label: 'Time of day', spec: time(6) },
  { id: 'ts-ntz', group: 'Date and time', label: 'Timestamp, no time zone (wall clock)', spec: ts(6, 'none') },
  { id: 'ts-instant', group: 'Date and time', label: 'Timestamp, point in time (UTC)', spec: ts(6, 'instant') },
  { id: 'ts-offset', group: 'Date and time', label: 'Timestamp with its offset kept', spec: ts(6, 'offset') },
  { id: 'ts-ns', group: 'Date and time', label: 'Timestamp, nanoseconds', spec: ts(9, 'none') },
  { id: 'interval-ym', group: 'Intervals', label: 'Interval, year to month', spec: { kind: 'interval', fields: 'year-month' } },
  { id: 'interval-dt', group: 'Intervals', label: 'Interval, day to second', spec: { kind: 'interval', fields: 'day-time' } },
  { id: 'json', group: 'Semi-structured', label: 'JSON document', spec: { kind: 'json', flavor: 'json' } },
  { id: 'array', group: 'Semi-structured', label: 'Array of integers', spec: { kind: 'array', element: int(64) } },
  { id: 'struct', group: 'Semi-structured', label: 'Struct (id, name)', spec: { kind: 'struct', fields: [{ name: 'id', type: int(64) }, { name: 'name', type: str(null) }] } },
  { id: 'map', group: 'Semi-structured', label: 'Map of text to integer', spec: { kind: 'map', key: str(null), value: int(64) } },
];

export interface MatrixCell {
  sql: string;
  rating: Rating;
  notes: Note[];
}

/** One row per concept, one cell per platform. */
export function matrixRow(concept: Concept): Record<Platform, MatrixCell> {
  const row = {} as Record<Platform, MatrixCell>;
  for (const p of PLATFORMS) {
    const notes: Note[] = [];
    const sql = render(concept.spec, p, notes);
    const kept = dedupe(notes);
    row[p] = { sql, rating: worst(kept), notes: kept };
  }
  return row;
}

/** Concepts whose label, group or any platform's type contains every word of `query`. */
export function searchConcepts(query: string): Concept[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...CONCEPTS];
  return CONCEPTS.filter((c) => {
    const row = matrixRow(c);
    const hay = [c.label, c.group, ...PLATFORMS.map((p) => row[p].sql)].join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
