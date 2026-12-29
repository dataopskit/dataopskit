import { describe, expect, it } from 'vitest';
import {
  CONCEPTS,
  MAX_INPUT_BYTES,
  MAX_LINES,
  MAX_NESTING_DEPTH,
  POSTGRES_TEXT_MAX,
  mapSpec,
  mapTypes,
  quoteColumn,
  matrixRow,
  parseType,
  PLATFORMS,
  RATINGS,
  searchConcepts,
  type Mapped,
  type Platform,
} from './logic.ts';
import { SQL13_SAMPLE_TYPES, sql13Tool } from './tool.ts';

/** Map one type, failing the test if it does not parse. */
function map(source: Platform, type: string, target: Platform): Mapped {
  const parsed = parseType(source, type);
  if (!parsed.ok) throw new Error(`${source} ${type}: ${parsed.message}`);
  return mapSpec(parsed.parsed, source, target);
}
const codes = (m: Mapped) => m.notes.map((n) => n.code);

/** One spelling per type family, as each platform writes it. */
const SPELLINGS: Record<Platform, string[]> = {
  snowflake: ['INT', 'NUMBER(12,2)', 'NUMBER', 'FLOAT', 'BOOLEAN', 'VARCHAR(100)', 'VARCHAR', 'CHAR(2)', 'BINARY', 'DATE', 'TIME', 'TIMESTAMP', 'TIMESTAMP_NTZ(9)', 'TIMESTAMP_LTZ', 'TIMESTAMP_TZ(3)', 'INTERVAL YEAR TO MONTH', 'INTERVAL DAY TO SECOND', 'VARIANT', 'OBJECT', 'ARRAY', 'ARRAY(INT)'],
  delta: ['TINYINT', 'SMALLINT', 'INT', 'BIGINT', 'DECIMAL(38,10)', 'DECIMAL', 'FLOAT', 'DOUBLE', 'BOOLEAN', 'STRING', 'VARCHAR(20)', 'CHAR(3)', 'BINARY', 'DATE', 'TIME', 'TIMESTAMP', 'TIMESTAMP_NTZ', 'INTERVAL YEAR TO MONTH', 'INTERVAL DAY TO SECOND', 'VARIANT', 'ARRAY<STRUCT<a: INT, b: STRING>>', 'MAP<STRING, BIGINT>'],
  bigquery: ['INT64', 'NUMERIC', 'NUMERIC(20,4)', 'BIGNUMERIC', 'BIGNUMERIC(50,20)', 'FLOAT64', 'BOOL', 'STRING', 'STRING(10)', 'BYTES', 'DATE', 'TIME', 'DATETIME', 'TIMESTAMP', 'INTERVAL', 'JSON', 'ARRAY<INT64>', 'STRUCT<id INT64, tags ARRAY<STRING>>'],
  postgres: ['smallint', 'integer', 'bigint', 'bigserial', 'numeric', 'numeric(12,2)', 'numeric(60,10)', 'real', 'double precision', 'float(10)', 'boolean', 'text', 'varchar(50)', 'character(4)', 'bytea', 'date', 'time(3)', 'timetz', 'timestamp', 'timestamptz', 'timestamp(3) with time zone', 'interval', 'interval year to month', 'json', 'jsonb', 'uuid', 'integer[]', 'text[][]'],
  teradata: ['BYTEINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'DECIMAL(18,2)', 'DECIMAL', 'NUMBER', 'NUMBER(10,2)', 'FLOAT', 'CHAR(2)', 'VARCHAR(200) CHARACTER SET UNICODE NOT CASESPECIFIC', 'VARCHAR(40000)', 'CLOB', 'BYTE(16)', 'VARBYTE(100)', 'BLOB', 'DATE', 'TIME(0)', 'TIME(6) WITH TIME ZONE', 'TIMESTAMP(0)', 'TIMESTAMP(6) WITH TIME ZONE', 'INTERVAL YEAR(4) TO MONTH', 'INTERVAL DAY(4) TO SECOND(6)', 'JSON'],
  duckdb: ['TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT', 'UTINYINT', 'UINTEGER', 'UBIGINT', 'UHUGEINT', 'DECIMAL', 'DECIMAL(38,6)', 'FLOAT', 'DOUBLE', 'BOOLEAN', 'VARCHAR', 'BLOB', 'DATE', 'TIME', 'TIMETZ', 'TIMESTAMP', 'TIMESTAMP_S', 'TIMESTAMP_MS', 'TIMESTAMP_NS', 'TIMESTAMPTZ', 'INTERVAL', 'JSON', 'UUID', 'INTEGER[]', 'STRUCT(a INTEGER, b VARCHAR)', 'MAP(VARCHAR, DOUBLE)'],
};

describe('every dialect pair', () => {
  for (const source of PLATFORMS) {
    for (const target of PLATFORMS) {
      if (source === target) continue;
      it(`${source} → ${target}: every spelling maps to a rated type`, () => {
        for (const type of SPELLINGS[source]) {
          const m = map(source, type, target);
          expect(m.sql, `${type}`).toMatch(/^[A-Z]/);
          expect(RATINGS).toContain(m.rating);
          // A rating above exact always says why.
          if (m.rating !== 'exact') expect(m.notes.some((n) => n.level === m.rating), `${type} → ${m.sql}`).toBe(true);
        }
      });
    }
  }

  it('mapping a type to its own platform is exact for the plain types', () => {
    for (const p of PLATFORMS) {
      for (const type of SPELLINGS[p].filter((t) => /^(SMALLINT|smallint|INT64|DATE|date|BIGINT|bigint)$/.test(t))) {
        expect(map(p, type, p).rating, `${p} ${type}`).toBe('exact');
      }
    }
  });
});

describe('integers', () => {
  it('Snowflake INT is NUMBER(38,0): elsewhere a 38-digit decimal, with a hint to check for BIGINT', () => {
    const m = map('snowflake', 'INT', 'delta');
    expect(m.sql).toBe('DECIMAL(38,0)');
    expect(m.rating).toBe('exact');
    expect(codes(m)).toEqual(['SNOWFLAKE_INT', 'NUMBER_38_0']);
    expect(map('snowflake', 'BIGINT', 'bigquery').sql).toBe('BIGNUMERIC(38,0)');
  });

  it('HUGEINT needs 39 digits: PostgreSQL holds it, the 38-digit platforms are flagged', () => {
    expect(map('duckdb', 'HUGEINT', 'postgres')).toMatchObject({ sql: 'NUMERIC(39,0)', rating: 'exact' });
    for (const [target, sql] of [['snowflake', 'NUMBER(38,0)'], ['delta', 'DECIMAL(38,0)'], ['teradata', 'DECIMAL(38,0)'], ['bigquery', 'BIGNUMERIC(38,0)']] as const) {
      const m = map('duckdb', 'HUGEINT', target);
      expect(m).toMatchObject({ sql, rating: 'precision-check' });
      expect(codes(m)).toContain('HUGEINT_RANGE');
    }
  });

  it('unsigned integers widen to the next signed type, and UBIGINT to a decimal', () => {
    expect(map('duckdb', 'UTINYINT', 'delta').sql).toBe('SMALLINT');
    expect(map('duckdb', 'UINTEGER', 'teradata').sql).toBe('BIGINT');
    expect(map('duckdb', 'UBIGINT', 'delta').sql).toBe('DECIMAL(20,0)');
    expect(map('duckdb', 'UBIGINT', 'bigquery').sql).toBe('NUMERIC(20,0)');
    expect(map('duckdb', 'UBIGINT', 'snowflake').sql).toBe('NUMBER(20,0)');
  });

  it('a 1-byte integer becomes BYTEINT in Teradata and SMALLINT in PostgreSQL', () => {
    expect(map('delta', 'TINYINT', 'teradata').sql).toBe('BYTEINT');
    expect(map('delta', 'TINYINT', 'postgres').sql).toBe('SMALLINT');
    expect(map('teradata', 'BYTEINT', 'bigquery').sql).toBe('INT64');
  });
});

describe('decimals', () => {
  it('bare DECIMAL means a different precision on each platform', () => {
    expect(map('duckdb', 'DECIMAL', 'snowflake').sql).toBe('NUMBER(18,3)');
    expect(map('delta', 'DECIMAL', 'snowflake').sql).toBe('NUMBER(10,0)');
    expect(map('teradata', 'DECIMAL', 'snowflake').sql).toBe('NUMBER(5,0)');
    expect(map('snowflake', 'NUMBER', 'delta').sql).toBe('DECIMAL(38,0)');
    expect(map('bigquery', 'NUMERIC', 'delta').sql).toBe('DECIMAL(38,9)');
    for (const [p, t] of [['duckdb', 'DECIMAL'], ['delta', 'DECIMAL'], ['bigquery', 'NUMERIC']] as const) {
      expect(codes(map(p, t, 'postgres')).some((c) => c.startsWith('BARE_'))).toBe(true);
    }
  });

  it('PostgreSQL numeric without precision needs a precision and scale elsewhere, and NaN is flagged', () => {
    const m = map('postgres', 'numeric', 'snowflake');
    expect(m).toMatchObject({ sql: 'NUMBER(38,9)', rating: 'precision-check' });
    expect(codes(m)).toEqual(['UNCONSTRAINED_NUMERIC', 'UNCONSTRAINED_DECIMAL', 'NUMERIC_SPECIALS']);
    expect(map('postgres', 'numeric', 'postgres')).toMatchObject({ sql: 'NUMERIC', rating: 'exact' });
  });

  it('a decimal wider than the target keeps its fraction where it can', () => {
    expect(map('postgres', 'numeric(40,20)', 'snowflake')).toMatchObject({ sql: 'NUMBER(38,18)', rating: 'precision-check' });
    expect(map('postgres', 'numeric(60,10)', 'delta')).toMatchObject({ sql: 'DECIMAL(38,9)', rating: 'precision-check' });
    expect(map('postgres', 'numeric(60,10)', 'postgres').sql).toBe('NUMERIC(60,10)');
  });

  describe('a decimal too wide for the target', () => {
    const wide = (source: Platform, type: string, target: Platform) => {
      const m = map(source, type, target);
      return { sql: m.sql, rating: m.rating, note: m.notes.find((n) => n.code === 'DECIMAL_TOO_WIDE')?.message };
    };

    it('keeps the decimal places, and says how many digits before the point are left', () => {
      const note = (name: string, p: number, kept: string, from: number, to: number) =>
        `${name} allows 38 digits; the source allows ${p}. ${kept} Digits before the point go from ${from} to ${to}: check the largest value.`;
      expect(wide('postgres', 'NUMERIC(40,2)', 'duckdb')).toEqual({ sql: 'DECIMAL(38,2)', rating: 'precision-check', note: note('DuckDB', 40, 'The 2 decimal places are kept.', 38, 36) });
      expect(wide('postgres', 'NUMERIC(40,2)', 'snowflake')).toEqual({ sql: 'NUMBER(38,2)', rating: 'precision-check', note: note('Snowflake', 40, 'The 2 decimal places are kept.', 38, 36) });
      expect(wide('postgres', 'NUMERIC(39,1)', 'snowflake')).toEqual({ sql: 'NUMBER(38,1)', rating: 'precision-check', note: note('Snowflake', 39, 'The 1 decimal place is kept.', 38, 37) });
      expect(wide('postgres', 'NUMERIC(60,9)', 'teradata').sql).toBe('DECIMAL(38,9)');
      // No decimal places, so none are mentioned.
      expect(wide('postgres', 'NUMERIC(40,0)', 'snowflake')).toEqual({
        sql: 'NUMBER(38,0)',
        rating: 'precision-check',
        note: 'Snowflake allows 38 digits; the source allows 40. Digits before the point go from 40 to 38: check the largest value.',
      });
    });

    it('shortens the fraction only to leave 29 digits before the point, and says so', () => {
      const both = (name: string, p: number, s: string, whole: string) =>
        `${name} allows 38 digits; the source allows ${p}. Decimal places go from ${s} and digits before the point from ${whole}: check the longest fraction and the largest value.`;
      expect(wide('postgres', 'NUMERIC(45,10)', 'duckdb')).toEqual({ sql: 'DECIMAL(38,9)', rating: 'precision-check', note: both('DuckDB', 45, '10 to 9', '35 to 29') });
      expect(wide('bigquery', 'BIGNUMERIC(50,20)', 'snowflake')).toEqual({ sql: 'NUMBER(38,9)', rating: 'precision-check', note: both('Snowflake', 50, '20 to 9', '30 to 29') });
      for (const [target, sql, name] of [['snowflake', 'NUMBER(38,9)', 'Snowflake'], ['delta', 'DECIMAL(38,9)', 'Databricks Delta']] as const) {
        for (const type of ['BIGNUMERIC', 'BIGNUMERIC(76,38)']) expect(wide('bigquery', type, target)).toEqual({ sql, rating: 'precision-check', note: both(name, 76, '38 to 9', '38 to 29') });
      }
      // Fewer than 29 digits before the point: all of them are kept.
      expect(wide('postgres', 'NUMERIC(40,20)', 'snowflake')).toEqual({
        sql: 'NUMBER(38,18)',
        rating: 'precision-check',
        note: 'Snowflake allows 38 digits; the source allows 40. Decimal places go from 20 to 18: check the longest fraction. The 20 digits before the point are kept.',
      });
    });

    it('says the same for BigQuery, whose limits are 38 digits on each side of the point', () => {
      const limit = 'BigQuery BIGNUMERIC allows 38 digits before the point and 38 decimal places.';
      expect(wide('postgres', 'NUMERIC(100,2)', 'bigquery')).toEqual({
        sql: 'BIGNUMERIC(40,2)',
        rating: 'precision-check',
        note: `${limit} The 2 decimal places are kept. Digits before the point go from 98 to 38: check the largest value.`,
      });
      expect(wide('postgres', 'NUMERIC(60,50)', 'bigquery')).toEqual({
        sql: 'BIGNUMERIC(48,38)',
        rating: 'precision-check',
        note: `${limit} Decimal places go from 50 to 38: check the longest fraction. The 10 digits before the point are kept.`,
      });
    });

    it('never gives up a digit without naming it, at any precision and scale', () => {
      for (const target of ['snowflake', 'delta', 'teradata', 'duckdb', 'bigquery'] as const) {
        for (let p = 1; p <= 90; p++) {
          for (let s = 0; s <= p; s++) {
            const { sql, note = '' } = wide('postgres', `NUMERIC(${p},${s})`, target);
            const [, toP, toS] = /\((\d+),(\d+)\)/.exec(sql)!.map(Number) as [number, number, number];
            const [whole, toWhole] = [p - s, toP - toS];
            const what = `NUMERIC(${p},${s}) to ${target}: ${sql}: ${note}`;
            expect(/decimal places go from (\d+) to (\d+)/i.exec(note)?.slice(1).map(Number), what).toEqual(toS < s ? [s, toS] : undefined);
            expect(/digits before the point (?:go )?from (\d+) to (\d+)/i.exec(note)?.slice(1).map(Number), what).toEqual(toWhole < whole ? [whole, toWhole] : undefined);
            expect(toWhole, what).toBeGreaterThanOrEqual(Math.min(whole, 29));
            expect(toS, what).toBeGreaterThanOrEqual(Math.min(s, 9));
          }
        }
      }
    });
  });

  it('BigQuery picks NUMERIC or BIGNUMERIC by its parameter rules', () => {
    expect(map('snowflake', 'NUMBER(12,2)', 'bigquery').sql).toBe('NUMERIC(12,2)');
    expect(map('snowflake', 'NUMBER(38,0)', 'bigquery').sql).toBe('BIGNUMERIC(38,0)');
    expect(map('snowflake', 'NUMBER(38,10)', 'bigquery')).toMatchObject({ sql: 'BIGNUMERIC(38,10)', rating: 'exact' });
    expect(map('postgres', 'numeric(100,2)', 'bigquery')).toMatchObject({ sql: 'BIGNUMERIC(40,2)', rating: 'precision-check' });
    expect(parseType('bigquery', 'NUMERIC(40,2)')).toMatchObject({ ok: false });
    expect(parseType('bigquery', 'NUMERIC(20,10)')).toMatchObject({ ok: false });
    expect(parseType('bigquery', 'BIGNUMERIC(76,38)')).toMatchObject({ ok: true });
    expect(parseType('bigquery', 'BIGNUMERIC(77,38)')).toMatchObject({ ok: false });
  });
});

describe('floating point and boolean', () => {
  it('Databricks FLOAT is 4 bytes; Snowflake FLOAT is 8', () => {
    expect(map('snowflake', 'FLOAT', 'delta').sql).toBe('DOUBLE');
    expect(map('snowflake', 'REAL', 'postgres').sql).toBe('DOUBLE PRECISION');
    const m = map('delta', 'FLOAT', 'snowflake');
    expect(m).toMatchObject({ sql: 'FLOAT', rating: 'exact' });
    expect(codes(m)).toContain('FLOAT_WIDENED');
    expect(map('postgres', 'float(10)', 'delta').sql).toBe('FLOAT');
    expect(map('postgres', 'float', 'delta').sql).toBe('DOUBLE');
  });

  it('Teradata has no BOOLEAN', () => {
    const m = map('postgres', 'boolean', 'teradata');
    expect(m).toMatchObject({ sql: 'BYTEINT', rating: 'unsupported' });
    expect(codes(m)).toEqual(['NO_BOOLEAN']);
    expect(map('duckdb', 'BOOLEAN', 'bigquery').sql).toBe('BOOL');
  });
});

describe('text and binary', () => {
  it('Teradata text is case-insensitive in Teradata mode; CASESPECIFIC turns that off', () => {
    const notCs = map('teradata', 'VARCHAR(200) CHARACTER SET UNICODE NOT CASESPECIFIC', 'snowflake');
    expect(notCs).toMatchObject({ sql: 'VARCHAR(200)', rating: 'behavior-diff' });
    expect(notCs.notes[0]!.message).toMatch(/^NOT CASESPECIFIC/);
    expect(map('teradata', 'VARCHAR(200)', 'delta').rating).toBe('behavior-diff');
    const cs = map('teradata', 'VARCHAR(200) CASESPECIFIC', 'delta');
    expect(cs.rating).toBe('exact');
    expect(codes(cs)).not.toContain('CASE_INSENSITIVE');
    expect(map('teradata', 'VARCHAR(200)', 'teradata').rating).toBe('exact');
  });

  it('blank-padded CHAR is flagged where the target does not pad', () => {
    expect(map('postgres', 'character(4)', 'snowflake')).toMatchObject({ sql: 'VARCHAR(4)', rating: 'behavior-diff' });
    expect(map('postgres', 'character(4)', 'teradata')).toMatchObject({ sql: 'CHAR(4) CHARACTER SET UNICODE', rating: 'exact' });
    expect(map('teradata', 'CHAR(2) CHARACTER SET LATIN', 'postgres').sql).toBe('CHAR(2)');
    // Snowflake CHAR does not pad, so it is not fixed.
    expect(map('snowflake', 'CHAR(2)', 'delta').rating).toBe('exact');
  });

  it('text without a length needs one in Teradata; long text becomes CLOB', () => {
    expect(map('delta', 'STRING', 'teradata')).toMatchObject({ sql: 'VARCHAR(256) CHARACTER SET UNICODE', rating: 'precision-check' });
    expect(map('teradata', 'VARCHAR(40000)', 'teradata').sql).toBe('CLOB CHARACTER SET UNICODE');
    expect(map('snowflake', 'VARCHAR(20000000)', 'postgres')).toMatchObject({ sql: 'TEXT', rating: 'precision-check' });
    expect(map('snowflake', 'VARCHAR(MAX)', 'postgres').sql).toBe('TEXT');
    expect(codes(map('snowflake', 'VARCHAR', 'postgres'))).toContain('NUL_CHARACTER');
    expect(parseType('teradata', 'VARCHAR')).toMatchObject({ ok: false, message: expect.stringContaining('needs a length') });
  });

  it('binary and UUID', () => {
    expect(map('postgres', 'bytea', 'bigquery').sql).toBe('BYTES');
    expect(map('teradata', 'VARBYTE(100)', 'snowflake').sql).toBe('BINARY(100)');
    expect(map('duckdb', 'BLOB', 'teradata')).toMatchObject({ sql: 'VARBYTE(64000)', rating: 'precision-check' });
    expect(map('postgres', 'uuid', 'duckdb').sql).toBe('UUID');
    expect(map('postgres', 'uuid', 'teradata').sql).toBe('CHAR(36) CHARACTER SET LATIN');
  });
});

describe('dates and times', () => {
  it('wall-clock timestamps: TIMESTAMP_NTZ, DATETIME, TIMESTAMP WITHOUT TIME ZONE', () => {
    expect(map('snowflake', 'TIMESTAMP_NTZ(6)', 'bigquery').sql).toBe('DATETIME');
    expect(map('bigquery', 'DATETIME', 'postgres').sql).toBe('TIMESTAMP(6) WITHOUT TIME ZONE');
    const delta = map('postgres', 'timestamp', 'delta');
    expect(delta).toMatchObject({ sql: 'TIMESTAMP_NTZ', rating: 'exact' });
    expect(codes(delta)).toContain('NTZ_FEATURE');
  });

  it('points in time: TIMESTAMPTZ, Delta TIMESTAMP, BigQuery TIMESTAMP', () => {
    expect(map('postgres', 'timestamptz', 'delta')).toMatchObject({ sql: 'TIMESTAMP', rating: 'exact' });
    expect(map('delta', 'TIMESTAMP', 'bigquery')).toMatchObject({ sql: 'TIMESTAMP', rating: 'exact' });
    expect(map('bigquery', 'TIMESTAMP', 'snowflake').sql).toBe('TIMESTAMP_TZ(6)');
    expect(map('snowflake', 'TIMESTAMP_LTZ(6)', 'postgres').sql).toBe('TIMESTAMP(6) WITH TIME ZONE');
  });

  it('a kept offset is dropped by PostgreSQL, Delta, BigQuery and DuckDB', () => {
    for (const target of ['postgres', 'delta', 'bigquery', 'duckdb'] as const) {
      const m = map('snowflake', 'TIMESTAMP_TZ(6)', target);
      expect(m.rating, target).toBe('behavior-diff');
      expect(codes(m)).toContain('OFFSET_DROPPED');
    }
    expect(map('teradata', 'TIMESTAMP(6) WITH TIME ZONE', 'snowflake')).toMatchObject({ sql: 'TIMESTAMP_TZ(6)', rating: 'exact' });
  });

  it('Snowflake defaults to nanoseconds; microsecond targets cut the extra digits', () => {
    const m = map('snowflake', 'TIMESTAMP_NTZ', 'postgres');
    expect(m).toMatchObject({ sql: 'TIMESTAMP(6) WITHOUT TIME ZONE', rating: 'precision-check' });
    expect(codes(m)).toContain('FRACTION_TRUNCATED');
    expect(map('snowflake', 'TIMESTAMP_NTZ', 'duckdb')).toMatchObject({ sql: 'TIMESTAMP_NS', rating: 'exact' });
    expect(map('duckdb', 'TIMESTAMP_NS', 'snowflake')).toMatchObject({ sql: 'TIMESTAMP_NTZ(9)', rating: 'exact' });
    expect(map('snowflake', 'TIME', 'postgres')).toMatchObject({ sql: 'TIME(6)', rating: 'precision-check' });
    expect(map('duckdb', 'TIMESTAMP_MS', 'postgres').sql).toBe('TIMESTAMP(3) WITHOUT TIME ZONE');
  });

  it('bare Snowflake TIMESTAMP depends on TIMESTAMP_TYPE_MAPPING', () => {
    const m = map('snowflake', 'TIMESTAMP', 'delta');
    expect(m.rating).toBe('behavior-diff');
    expect(codes(m)[0]).toBe('TIMESTAMP_MAPPING');
    // On Snowflake itself the setting is the same, so only info notes stay.
    expect(map('snowflake', 'TIMESTAMP', 'snowflake').rating).toBe('exact');
  });

  it('a time with a zone loses it where TIME has none', () => {
    expect(map('postgres', 'timetz', 'snowflake')).toMatchObject({ sql: 'TIME(6)', rating: 'behavior-diff' });
    expect(map('postgres', 'timetz', 'teradata').sql).toBe('TIME(6) WITH TIME ZONE');
    expect(map('postgres', 'time(3)', 'delta').sql).toBe('TIME');
  });

  it('precision above the platform maximum is a parse error', () => {
    expect(parseType('postgres', 'timestamp(9)')).toMatchObject({ ok: false });
    expect(parseType('snowflake', 'TIMESTAMP_NTZ(9)')).toMatchObject({ ok: true });
  });
});

describe('intervals', () => {
  it('a PostgreSQL interval mixes months and seconds, which split elsewhere', () => {
    const m = map('postgres', 'interval', 'snowflake');
    expect(m).toMatchObject({ sql: 'INTERVAL DAY TO SECOND', rating: 'behavior-diff' });
    expect(codes(m)).toContain('INTERVAL_FIELDS');
    expect(map('postgres', 'interval year to month', 'delta')).toMatchObject({ sql: 'INTERVAL YEAR TO MONTH', rating: 'exact' });
    expect(map('teradata', 'INTERVAL DAY(4) TO SECOND(6)', 'duckdb')).toMatchObject({ sql: 'INTERVAL', rating: 'exact' });
    expect(map('delta', 'INTERVAL DAY TO SECOND', 'teradata')).toMatchObject({ sql: 'INTERVAL DAY(4) TO SECOND(6)', rating: 'precision-check' });
    expect(parseType('delta', 'INTERVAL YEAR TO SECOND')).toMatchObject({ ok: false });
  });
});

describe('semi-structured', () => {
  it('JSON becomes VARIANT, JSONB or JSON, with each target’s caveat', () => {
    expect(map('postgres', 'jsonb', 'snowflake')).toMatchObject({ sql: 'VARIANT', rating: 'exact' });
    expect(codes(map('snowflake', 'VARIANT', 'delta'))).toContain('VARIANT_FEATURE');
    expect(codes(map('bigquery', 'JSON', 'postgres'))).toContain('JSONB');
    expect(map('teradata', 'JSON', 'bigquery').sql).toBe('JSON');
  });

  it('nested types keep their element types where the target has them', () => {
    expect(map('delta', 'ARRAY<STRUCT<a: INT, b: STRING>>', 'bigquery').sql).toBe('ARRAY<STRUCT<a INT64, b STRING>>');
    expect(map('bigquery', 'STRUCT<id INT64, tags ARRAY<STRING>>', 'duckdb').sql).toBe('STRUCT(id BIGINT, tags VARCHAR[])');
    expect(map('duckdb', 'STRUCT(a INTEGER, b VARCHAR)', 'delta').sql).toBe('STRUCT<a: INT, b: STRING>');
    expect(map('postgres', 'integer[]', 'delta').sql).toBe('ARRAY<INT>');
    expect(map('duckdb', 'MAP(VARCHAR, DOUBLE)', 'delta').sql).toBe('MAP<STRING, DOUBLE>');
  });

  it('Snowflake ARRAY and OBJECT do not check element types', () => {
    const m = map('delta', 'ARRAY<BIGINT>', 'snowflake');
    expect(m).toMatchObject({ sql: 'ARRAY', rating: 'behavior-diff' });
    expect(codes(m)).toContain('SEMI_STRUCTURED');
  });

  it('BigQuery has no MAP and no array of arrays', () => {
    expect(map('delta', 'MAP<STRING, BIGINT>', 'bigquery')).toMatchObject({ sql: 'ARRAY<STRUCT<key STRING, value INT64>>', rating: 'behavior-diff' });
    expect(map('postgres', 'text[][]', 'bigquery')).toMatchObject({ sql: 'ARRAY<STRUCT<inner ARRAY<STRING>>>', rating: 'unsupported' });
  });

  it('Teradata and PostgreSQL hold structs and maps as JSON', () => {
    expect(map('delta', 'MAP<STRING, BIGINT>', 'teradata')).toMatchObject({ sql: 'JSON CHARACTER SET UNICODE', rating: 'behavior-diff' });
    expect(map('delta', 'STRUCT<a: INT>', 'postgres')).toMatchObject({ sql: 'JSONB', rating: 'behavior-diff' });
  });
});

describe('agrees with SQL-07 (Schema to DDL) for DuckDB types', () => {
  // packages/tools/SQL-07/logic.ts SCALARS, written out.
  const SQL07: Record<string, Record<'snowflake' | 'delta' | 'teradata' | 'postgres', string>> = {
    BIGINT: { snowflake: 'NUMBER(19,0)', delta: 'BIGINT', teradata: 'BIGINT', postgres: 'BIGINT' },
    INTEGER: { snowflake: 'NUMBER(10,0)', delta: 'INT', teradata: 'INTEGER', postgres: 'INTEGER' },
    SMALLINT: { snowflake: 'NUMBER(5,0)', delta: 'SMALLINT', teradata: 'SMALLINT', postgres: 'SMALLINT' },
    TINYINT: { snowflake: 'NUMBER(3,0)', delta: 'TINYINT', teradata: 'BYTEINT', postgres: 'SMALLINT' },
    DOUBLE: { snowflake: 'FLOAT', delta: 'DOUBLE', teradata: 'FLOAT', postgres: 'DOUBLE PRECISION' },
    FLOAT: { snowflake: 'FLOAT', delta: 'FLOAT', teradata: 'FLOAT', postgres: 'REAL' },
    VARCHAR: { snowflake: 'VARCHAR', delta: 'STRING', teradata: 'VARCHAR(256) CHARACTER SET UNICODE', postgres: 'TEXT' },
    DATE: { snowflake: 'DATE', delta: 'DATE', teradata: 'DATE', postgres: 'DATE' },
    TIMESTAMP: { snowflake: 'TIMESTAMP_NTZ(6)', delta: 'TIMESTAMP_NTZ', teradata: 'TIMESTAMP(6)', postgres: 'TIMESTAMP(6) WITHOUT TIME ZONE' },
    TIMESTAMPTZ: { snowflake: 'TIMESTAMP_TZ(6)', delta: 'TIMESTAMP', teradata: 'TIMESTAMP(6) WITH TIME ZONE', postgres: 'TIMESTAMP(6) WITH TIME ZONE' },
    'DECIMAL(12,2)': { snowflake: 'NUMBER(12,2)', delta: 'DECIMAL(12,2)', teradata: 'DECIMAL(12,2)', postgres: 'NUMERIC(12,2)' },
  };
  for (const [type, targets] of Object.entries(SQL07)) {
    it(type, () => {
      for (const [target, sql] of Object.entries(targets)) expect(map('duckdb', type, target as Platform).sql, target).toBe(sql);
    });
  }
});

describe('parsing', () => {
  it('reads aliases, spacing and case', () => {
    expect(map('postgres', 'Character  Varying ( 30 )', 'bigquery').sql).toBe('STRING(30)');
    expect(map('postgres', 'TIMESTAMP(3) WITH TIME ZONE', 'snowflake').sql).toBe('TIMESTAMP_TZ(3)');
    expect(map('delta', 'long', 'postgres').sql).toBe('BIGINT');
  });

  it('names what it cannot read', () => {
    expect(parseType('snowflake', 'GEOGRAPHY')).toMatchObject({ ok: false, message: 'GEOGRAPHY is not a Snowflake type this tool knows.' });
    expect(parseType('delta', 'DECIMAL(10,2')).toMatchObject({ ok: false });
    expect(parseType('delta', 'ARRAY<INT')).toMatchObject({ ok: false });
    expect(parseType('delta', 'DECIMAL(39,0)')).toMatchObject({ ok: false });
    expect(parseType('delta', 'DECIMAL(5,6)')).toMatchObject({ ok: false });
    expect(parseType('delta', '')).toMatchObject({ ok: false, message: 'The type is empty.' });
    expect(parseType('delta', 'INT; DROP')).toMatchObject({ ok: false });
    expect(parseType('delta', 'STRUCT<>')).toMatchObject({ ok: false });
  });
});

describe('mapTypes: column lists', () => {
  it('maps the sample: Teradata to Snowflake', () => {
    const r = mapTypes({ types: SQL13_SAMPLE_TYPES }, { source: 'teradata', target: 'snowflake' });
    if (!r.ok) throw new Error('sample failed');
    expect(r.output.lines.map((l) => [l.column, l.sql, l.rating])).toEqual([
      ['customer_id', 'NUMBER(10,0)', 'exact'],
      ['customer_name', 'VARCHAR(200)', 'behavior-diff'],
      ['country_code', 'VARCHAR(2)', 'behavior-diff'],
      ['balance', 'NUMBER(18,2)', 'exact'],
      ['credit_score', 'NUMBER(38,9)', 'precision-check'],
      ['is_active', 'NUMBER(3,0)', 'exact'],
      ['opened_at', 'TIMESTAMP_NTZ(6)', 'exact'],
      ['updated_at', 'TIMESTAMP_TZ(6)', 'exact'],
      ['tenure', 'INTERVAL DAY TO SECOND', 'exact'],
      ['preferences', 'VARIANT', 'exact'],
    ]);
    expect(r.output.counts).toEqual({ exact: 7, 'precision-check': 1, 'behavior-diff': 2, unsupported: 0 });
    expect(r.output.columnList.split('\n')[0]).toBe('customer_id NUMBER(10,0),');
    expect(r.output.columnList.endsWith('preferences VARIANT')).toBe(true);
    expect(r.diagnostics).toEqual([]);
  });

  it('reads a CREATE TABLE, skipping constraints, comments and table clauses', () => {
    const ddl = `CREATE TABLE sales.orders (
  "Order Id" bigint NOT NULL,   -- key
  amount numeric(12,2) DEFAULT 0,
  note text COLLATE "C",
  created timestamp with time zone,
  location text,
  cluster_id int,
  PRIMARY KEY ("Order Id")
)
PARTITION BY RANGE (created);`;
    const r = mapTypes({ types: ddl }, { source: 'postgres', target: 'delta' });
    if (!r.ok) throw new Error('failed');
    expect(r.output.lines.map((l) => [l.column, l.sourceType, l.sql])).toEqual([
      ['Order Id', 'bigint', 'BIGINT'],
      ['amount', 'numeric(12,2)', 'DECIMAL(12,2)'],
      ['note', 'text', 'STRING'],
      ['created', 'timestamp with time zone', 'TIMESTAMP'],
      ['location', 'text', 'STRING'],
      ['cluster_id', 'int', 'INT'],
    ]);
  });

  describe('a CREATE TABLE maps the same wherever its line breaks fall (#128)', () => {
    const columns = (types: string, source: Platform = 'postgres') => {
      const r = mapTypes({ types }, { source, target: 'snowflake' });
      if (!r.ok) throw new Error(r.diagnostics[0]?.code);
      return r.output.lines.map((l) => (l.ok ? `${l.column} ${l.sourceType}` : `NOT READ ${l.column}: ${l.error}`));
    };
    const two = ['id integer', 'name text'];

    it.each([
      ['on one line', 'CREATE TABLE a (id integer, name text);'],
      ['first column after the bracket', 'CREATE TABLE a (id integer,\n  name text);'],
      ['last column before the bracket', 'CREATE TABLE a (\n  id integer,\n  name text);'],
      ['leading commas', 'CREATE TABLE a (\n    id integer\n  , name text\n);'],
      ['two on a line', 'CREATE TABLE a (\n  id integer, name text\n);'],
      ['bracket on its own line', 'CREATE TABLE a\n(\n  id integer,\n  name text\n)'],
      ['a type on the next line', 'CREATE TABLE a (id\n  integer NOT\n  NULL, name\n text)'],
      ['Windows line endings', 'CREATE TABLE a (id integer,\r\n  name text);\r\n'],
      ['no CREATE TABLE before the bracket', '(id integer,\n name text)'],
      ['no brackets at all', 'id integer, name text'],
      ['no closing bracket', 'CREATE TABLE a (id integer,\n name text'],
      ['a missing comma', 'CREATE TABLE a (\n id integer\n name text\n)'],
      ['a missing comma after a constraint', 'CREATE TABLE a (\n id integer,\n PRIMARY KEY (id)\n name text\n)'],
      ['a table that was never closed', 'CREATE TABLE a (\n id integer\nCREATE TABLE b (\n name text\n)'],
      ['a constraint over two lines', 'CREATE TABLE a (id integer,\n FOREIGN KEY (id)\n  REFERENCES b (id)\n  ON DELETE CASCADE,\n name text)'],
      ['options after the list', "CREATE TABLE a (id integer, name text) WITH (fillfactor = 70, x = 'b') TABLESPACE t;"],
      ['options over several lines', 'CREATE TABLE a (id integer, name text) PARTITION BY RANGE (\n  id,\n  name\n);'],
      ['comments with commas and brackets', "/* a, b ( */\nCREATE TABLE a ( -- key, (main\n id integer, /* old, int ) */ name text -- it's (last,\n)"],
      ['quotes with commas and brackets', "CREATE TABLE a (id integer DEFAULT (1), name text DEFAULT 'a, (b' NOT NULL)"],
      ['key constraints', 'CREATE TABLE a (id integer, name text, PRIMARY KEY (id, name), CONSTRAINT u UNIQUE (id, name))'],
      ['a missing opening bracket', 'CREATE TABLE a\nid integer,\nname text'],
      ['a table name in quotes', 'CREATE TABLE IF NOT EXISTS "my (odd), name" (id integer, name text)'],
      ['a temporary table', 'create or replace temporary table a (id integer, name text)'],
    ])('%s', (_, types) => expect(columns(types)).toEqual(two));

    it('keeps commas inside a type, and comparisons in a CHECK', () => {
      expect(columns('CREATE TABLE a (amount numeric(12, 2) CHECK (amount < 5), qty int CHECK (qty > 0), tags text[])')).toEqual([
        'amount numeric(12, 2)',
        'qty int',
        'tags text[]',
      ]);
      expect(columns('CREATE TABLE a (s STRUCT<id INT64, name STRING>, l ARRAY<STRUCT<\n  x INT64,\n  y NUMERIC(10, 2)\n>>, z DATE)', 'bigquery')).toEqual([
        's STRUCT<id INT64, name STRING>',
        'l ARRAY<STRUCT<   x INT64,   y NUMERIC(10, 2) >>',
        'z DATE',
      ]);
      expect(columns('CREATE TABLE a (m MAP<STRING, INT>, n INT) USING delta', 'delta')).toEqual(['m MAP<STRING, INT>', 'n INT']);
    });

    it('reads Teradata table options before the list', () => {
      expect(
        columns('CREATE MULTISET TABLE db.a ,NO FALLBACK ,\n     NO BEFORE JOURNAL,\n     DEFAULT MERGEBLOCKRATIO\n     (\n      id INTEGER NOT NULL,\n      d DATE FORMAT \'YYYY-MM-DD\')\nPRIMARY INDEX ( id );', 'teradata'),
      ).toEqual(['id INTEGER', 'd DATE']);
    });

    it('reads every table, and escaped quotes by the rules of the source', () => {
      expect(columns('CREATE TABLE a (id integer); CREATE TABLE b (name text);\nCREATE TABLE c (d date)')).toEqual([...two, 'd date']);
      expect(columns("CREATE TABLE a (id INT COMMENT 'it\\'s, (a', name STRING)", 'delta')).toEqual(['id INT', 'name STRING']);
      expect(columns("CREATE TABLE a (id integer DEFAULT '\\', name text)")).toEqual(two);
    });

    it('never swallows the columns after a stray quote, and reports what it cannot read', () => {
      expect(columns("CREATE TABLE a (\n id integer DEFAULT it's,\n name text\n)")).toEqual(two);
      expect(columns('CREATE TABLE a (id integer, odd TYPEX, name text)')).toEqual(['id integer', 'NOT READ odd: TYPEX is not a PostgreSQL type this tool knows.', 'name text']);
      const broken = columns('CREATE TABLE a (\n odd TYPEX\n name text\n)');
      expect(broken).toHaveLength(2);
      expect(broken[1]).toBe('name text');
    });

    it('reports the line each column starts on', () => {
      const r = mapTypes({ types: '-- note\nCREATE TABLE a (id integer,\n\n  name\n  text, odd TYPEX\n)' }, { source: 'postgres', target: 'snowflake' });
      expect(r.ok && r.output.lines.map((l) => l.line)).toEqual([2, 4, 5]);
    });
  });

  it('bare types get numbered names in the column list, and bad lines are reported', () => {
    const r = mapTypes({ types: 'INT64\nmystery TYPEX\nSTRING' }, { source: 'bigquery', target: 'postgres' });
    if (!r.ok) throw new Error('failed');
    expect(r.output.lines[1]).toMatchObject({ ok: false, column: 'mystery', error: 'TYPEX is not a BigQuery type this tool knows.' });
    expect(r.output.failed).toBe(1);
    expect(r.output.columnList).toBe('column_1 BIGINT,\ncolumn_2 TEXT');
    expect(r.diagnostics.map((d) => d.code)).toEqual(['UNREADABLE_TYPES']);
  });

  it('skips CHECK, OPTIONS, COMMENT and TABLESPACE lines, but keeps columns with those names', () => {
    const ddl = `CREATE TABLE orders (
  id bigint,
  comment text,
  options jsonb,
  CHECK (id > 0)
)
OPTIONS (description = 'orders')
COMMENT = 'all orders'
COMMENT 'hive style'
TABLESPACE pg_default;
COMMENT ON COLUMN orders.id IS 'key';`;
    const r = mapTypes({ types: ddl }, { source: 'postgres', target: 'snowflake' });
    if (!r.ok) throw new Error('failed');
    expect(r.output.lines.map((l) => [l.column, l.ok])).toEqual([
      ['id', true],
      ['comment', true],
      ['options', true],
    ]);
    expect(r.output.failed).toBe(0);
    expect(r.diagnostics).toEqual([]);
  });

  for (const source of PLATFORMS) {
    for (const target of PLATFORMS) {
      it(`checks column identity from ${source} to ${target}`, () => {
        const q = source === 'bigquery' || source === 'delta' ? '`' : '"';
        const type = source === 'bigquery' ? 'INT64' : 'INTEGER';
        const columns = (...names: string[]) => {
          const r = mapTypes({ types: names.map(n => n + ' ' + type).join(', ') }, { source, target });
          if (!r.ok || r.output.failed) throw new Error(JSON.stringify(r.diagnostics));
          return {
            names: r.output.columnList.split('\n').map(row => row.split(' ')[0]),
            collision: r.diagnostics.find(d => d.code === 'COLUMN_NAME_COLLISION'),
          };
        };
        const sensitive = target === 'postgres' || target === 'snowflake';
        const quote = target === 'bigquery' || target === 'delta' ? '`' : '"';
        expect(columns(q + 'UPPER_ID' + q, q + 'lower_id' + q, q + 'Mixed' + q)).toEqual({
          names: [
            sensitive && source === 'postgres' ? '"UPPER_ID"' : 'UPPER_ID',
            sensitive && source === 'snowflake' ? '"lower_id"' : 'lower_id',
            quote + 'Mixed' + quote,
          ],
          collision: undefined,
        });
        const other = source === 'snowflake' ? 'id' : 'ID';
        const pair = columns('id', 'middle', q + other + q);
        if (sensitive && (source === 'postgres' || source === 'snowflake')) {
          expect(pair.collision).toBeUndefined();
          expect(pair.names).toEqual([source === target ? 'id' : source === 'postgres' ? '"id"' : '"ID"', 'middle', '"' + other + '"']);
        } else {
          expect(pair.names).toHaveLength(3);
          expect(pair.collision?.message).toMatch(/rename/i);
        }
      });
    }
  }

  it('checks generated names and repeated names even after resolving another pair', () => {
    const r = mapTypes({ types: 'id int, "ID" int, int, column_3 int, repeated int, repeated int' },
      { source: 'postgres', target: 'snowflake' });
    if (!r.ok) throw new Error('failed');
    expect(r.output.columnList.split('\n')).toHaveLength(6);
    const messages = r.diagnostics.map(d => d.message).join(' ');
    expect(messages).toContain('column_3');
    expect(messages).toContain('repeated');
  });

  it('quotes reserved, mixed-case and unusual names in the column list', () => {
    const ddl = '"Order Id" bigint,\n"CustomerName" text,\norder int,\n"date" date,\nuser_id int,\nMixedCase int';
    const names = (target: 'snowflake' | 'postgres' | 'bigquery' | 'delta') => {
      const r = mapTypes({ types: ddl }, { source: 'postgres', target });
      if (!r.ok) throw new Error('failed');
      return r.output.columnList.split('\n').map((l) => l.split(' ').slice(0, -1).join(' '));
    };
    // Quoted names keep their case; unquoted reserved words take the target's case; plain and
    // unquoted mixed-case names stay as written, since both platforms fold them the same way.
    expect(names('snowflake')).toEqual(['"Order Id"', '"CustomerName"', '"ORDER"', '"date"', 'user_id', 'MixedCase']);
    expect(names('postgres')).toEqual(['"Order Id"', '"CustomerName"', '"order"', '"date"', 'user_id', 'MixedCase']);
    expect(names('bigquery')).toEqual(['`Order Id`', '`CustomerName`', '`order`', '`date`', 'user_id', 'MixedCase']);
    expect(names('delta')).toEqual(['`Order Id`', '`CustomerName`', '`order`', '`date`', 'user_id', 'MixedCase']);
    expect(quoteColumn('a`b', true, 'bigquery')).toBe('`a\\`b`');
    expect(quoteColumn('a`b', true, 'delta')).toBe('`a``b`');
    expect(quoteColumn('say "hi"', true, 'teradata')).toBe('"say ""hi"""');
  });

  it('limits: empty, too large, too many lines', () => {
    expect(mapTypes({ types: '  \n' }, { source: 'delta', target: 'postgres' })).toMatchObject({ ok: false, diagnostics: [{ code: 'NO_TYPES' }] });
    expect(mapTypes({ types: 'x'.repeat(MAX_INPUT_BYTES + 1) }, { source: 'delta', target: 'postgres' })).toMatchObject({ ok: false, diagnostics: [{ code: 'INPUT_TOO_LARGE' }] });
    const many = mapTypes({ types: Array.from({ length: MAX_LINES + 5 }, (_, i) => `c${i} INT`).join('\n') }, { source: 'delta', target: 'postgres' });
    if (!many.ok) throw new Error('failed');
    expect(many.output.lines).toHaveLength(MAX_LINES);
    expect(many.diagnostics.map((d) => d.code)).toEqual(['TOO_MANY_LINES']);
  });

  it('rejects deeply nested arrays and complex types without overflowing the stack', () => {
    const okBrackets = `INT${'[]'.repeat(MAX_NESTING_DEPTH)}`;
    expect(parseType('postgres', okBrackets).ok).toBe(true);

    const deepBrackets = `INT${'[]'.repeat(2000)}`;
    const bracketRes = mapTypes({ types: deepBrackets }, { source: 'postgres', target: 'bigquery' });
    if (!bracketRes.ok) throw new Error('expected result with line error');
    expect(bracketRes.output.lines[0]).toMatchObject({ ok: false, error: expect.stringContaining(`${MAX_NESTING_DEPTH} levels`) });

    const deepArray = `${'ARRAY<'.repeat(1000)}INT${'>'.repeat(1000)}`;
    expect(parseType('delta', deepArray)).toMatchObject({ ok: false, message: expect.stringContaining(`${MAX_NESTING_DEPTH} levels`) });

    const deepList = `${'LIST('.repeat(1000)}INT${')'.repeat(1000)}`;
    expect(parseType('duckdb', deepList)).toMatchObject({ ok: false, message: expect.stringContaining(`${MAX_NESTING_DEPTH} levels`) });
  });

  it('refuses PostgreSQL VARCHAR and CHAR lengths outside 1 to 10,485,760', () => {
    expect(map('postgres', `VARCHAR(${POSTGRES_TEXT_MAX})`, 'snowflake')).toMatchObject({ sql: `VARCHAR(${POSTGRES_TEXT_MAX})`, rating: 'exact' });
    expect(parseType('postgres', 'VARCHAR(20000000)')).toMatchObject({ ok: false, message: expect.stringContaining('10,485,760') });
    expect(parseType('postgres', 'CHAR(20000000)')).toMatchObject({ ok: false, message: expect.stringContaining('10,485,760') });
    const mapped = mapTypes({ types: 'VARCHAR(20000000)' }, { source: 'postgres', target: 'snowflake' });
    if (!mapped.ok) throw new Error('expected result with line error');
    expect(mapped.output.lines[0]).toMatchObject({ ok: false, error: expect.stringContaining('10,485,760') });
  });

  it('refuses a length of 0 and says why, without the advice for long text', () => {
    const zero: [Platform, string[]][] = [
      ['snowflake', ['VARCHAR(0)', 'CHAR(0)', 'STRING(0)', 'BINARY(0)', 'ARRAY(VARCHAR(0))']],
      ['delta', ['VARCHAR(0)', 'CHAR(0)', 'STRUCT<a: VARCHAR(0)>']],
      ['bigquery', ['STRING(0)', 'BYTES(0)']],
      ['postgres', ['VARCHAR(0)', 'CHAR(0)', 'CHARACTER VARYING(0)']],
      ['teradata', ['VARCHAR(0)', 'CHAR(0)', 'BYTE(0)', 'VARBYTE(0)']],
    ];
    for (const [platform, types] of zero)
      for (const type of types)
        expect(parseType(platform, type), `${platform} ${type}`).toEqual({
          ok: false,
          message: expect.stringMatching(/^[A-Z ]+\(0\) cannot hold any (text|bytes)\. Use a length of at least 1\.$/),
        });
    expect(parseType('postgres', 'VARCHAR(1)')).toMatchObject({ ok: true });
    // DuckDB ignores the length, so 0 is no limit there and must not reach the other platforms.
    expect(map('duckdb', 'VARCHAR(0)', 'bigquery').sql).toBe('STRING');
  });
});

describe('matrix', () => {
  it('every concept renders on every platform, and ratings above exact say why', () => {
    for (const c of CONCEPTS) {
      const row = matrixRow(c);
      for (const p of PLATFORMS) {
        expect(row[p].sql, `${c.id} ${p}`).toMatch(/^[A-Z]/);
        if (row[p].rating !== 'exact') expect(row[p].notes.some((n) => n.level === row[p].rating)).toBe(true);
      }
    }
    expect(new Set(CONCEPTS.map((c) => c.id)).size).toBe(CONCEPTS.length);
  });

  it('search matches labels, groups and any platform’s spelling', () => {
    expect(searchConcepts('').length).toBe(CONCEPTS.length);
    expect(searchConcepts('datetime').map((c) => c.id)).toEqual(['ts-ntz', 'ts-ns']);
    expect(searchConcepts('bignumeric').map((c) => c.id)).toEqual(['int128', 'dec-38-0', 'dec-38-10']);
    expect(searchConcepts('interval day').map((c) => c.id)).toEqual(['interval-dt']);
    expect(searchConcepts('nothing like this')).toEqual([]);
  });
});

describe('tool definition', () => {
  it('runs the sample through the schemas', async () => {
    expect(sql13Tool.optionsSchema.safeParse(sql13Tool.sample.options).success).toBe(true);
    expect(sql13Tool.optionsSchema.safeParse({ source: 'oracle', target: 'delta' }).success).toBe(false);
    const r = await sql13Tool.run(sql13Tool.sample.input, sql13Tool.sample.options, {} as never);
    expect(r.ok).toBe(true);
  });
});
