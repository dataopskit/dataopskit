import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decimalType, hasFractionDecimal, textSql, widenFractionDecimals } from './decimal-text.ts';
import { csvSelect } from './export.ts';
import { NodeDuckDBEngine } from './node-engine.ts';

describe('decimal text (pure)', () => {
  it('reads a whole DECIMAL type only', () => {
    expect(decimalType('DECIMAL(2,2)')).toEqual({ precision: 2, scale: 2 });
    expect(decimalType(' numeric(38, 0) ')).toEqual({ precision: 38, scale: 0 });
    expect(decimalType('DECIMAL(2,2)[]')).toBeNull();
    expect(decimalType('VARCHAR')).toBeNull();
  });

  it('widens DECIMAL(p,p) at any depth, and nothing else', () => {
    expect(widenFractionDecimals('DECIMAL(2,2)')).toBe('DECIMAL(3,2)');
    expect(widenFractionDecimals('DECIMAL(37,37)')).toBe('DECIMAL(38,37)');
    expect(widenFractionDecimals('DECIMAL(18,18)[]')).toBe('DECIMAL(19,18)[]');
    expect(widenFractionDecimals('STRUCT(x DECIMAL(2,2), y DECIMAL(1,1)[], z DECIMAL(3,2))')).toBe('STRUCT(x DECIMAL(3,2), y DECIMAL(2,1)[], z DECIMAL(3,2))');
    expect(widenFractionDecimals('MAP(DECIMAL(1,1), UNION(a DECIMAL(4,4), b VARCHAR))')).toBe('MAP(DECIMAL(2,1), UNION(a DECIMAL(5,4), b VARCHAR))');
    // Unchanged strings are returned as they are, so callers can tell.
    for (const type of ['DECIMAL(3,2)', 'DECIMAL(38,0)', 'DECIMAL(38,38)', 'VARCHAR', 'DOUBLE', 'HUGEINT', 'DECIMAL(38,38)[]']) {
      const same = type.slice();
      expect(widenFractionDecimals(same)).toBe(same);
    }
  });

  it('leaves quoted names and ENUM labels alone', () => {
    expect(widenFractionDecimals('STRUCT("DECIMAL(2,2)" INTEGER, "a ""DECIMAL(1,1)""" VARCHAR)')).toBe('STRUCT("DECIMAL(2,2)" INTEGER, "a ""DECIMAL(1,1)""" VARCHAR)');
    expect(widenFractionDecimals("ENUM('DECIMAL(1,1)', 'it''s DECIMAL(2,2)')")).toBe("ENUM('DECIMAL(1,1)', 'it''s DECIMAL(2,2)')");
    expect(widenFractionDecimals('STRUCT("DECIMAL(2,2)" DECIMAL(2,2), XDECIMAL INTEGER)')).toBe('STRUCT("DECIMAL(2,2)" DECIMAL(3,2), XDECIMAL INTEGER)');
  });

  it('says which types lose a zero in DuckDB text', () => {
    expect(['DECIMAL(2,2)', 'DECIMAL(38,38)', 'DECIMAL(1,1)[]', 'STRUCT(x DECIMAL(2,2))'].map(hasFractionDecimal)).toEqual([true, true, true, true]);
    expect(['DECIMAL(3,2)', 'DECIMAL(38,0)', 'VARCHAR', 'DECIMAL(38,38)[]'].map(hasFractionDecimal)).toEqual([false, false, false, false]);
  });

  it('builds text SQL without DOUBLE', () => {
    expect(textSql('x', 'VARCHAR')).toBe('CAST(x AS VARCHAR)');
    expect(textSql('x', 'DECIMAL(3,2)')).toBe('CAST(x AS VARCHAR)');
    expect(textSql('x', 'DECIMAL(2,2)')).toBe('CAST(CAST(x AS DECIMAL(3,2)) AS VARCHAR)');
    expect(textSql('x', 'DECIMAL(38,38)')).toBe("regexp_replace(CAST(x AS VARCHAR), '^(-?)\\.', '\\10.')");
    for (const type of ['DECIMAL(2,2)', 'DECIMAL(38,38)', 'STRUCT(x DECIMAL(2,2))']) expect(textSql('x', type)).not.toMatch(/DOUBLE|FLOAT|JSON/);
  });

  it('rewrites a CSV export only when a column needs it, keeping its name', () => {
    expect(csvSelect('Q', [{ name: 'a', type: 'DECIMAL(3,2)' }, { name: 's', type: 'VARCHAR' }])).toBe('Q');
    expect(csvSelect('Q', [{ name: 'a"b', type: 'DECIMAL(2,2)' }, { name: 'f', type: 'DECIMAL(38,38)' }, { name: 'n', type: 'INTEGER' }])).toBe(
      `SELECT * REPLACE (CAST("a""b" AS DECIMAL(3,2)) AS "a""b", regexp_replace(CAST("f" AS VARCHAR), '^(-?)\\.', '\\10.') AS "f") FROM (\nQ\n)`,
    );
  });
});

describe('textSql in DuckDB', () => {
  let engine: NodeDuckDBEngine;
  beforeAll(async () => {
    engine = new NodeDuckDBEngine();
    await engine.ready();
  }, 60_000);
  afterAll(async () => {
    await engine.close();
  });

  const textOf = async (literal: string, type: string) => (await engine.query(`SELECT ${textSql(`CAST(${literal} AS ${type})`, type)} AS t`)).rows[0]!.t;

  it('writes the zero for every DECIMAL(p,p), keeps every digit, and keeps NULL', async () => {
    expect(await textOf("'0.25'", 'DECIMAL(2,2)')).toBe('0.25');
    expect(await textOf("'-0.05'", 'DECIMAL(2,2)')).toBe('-0.05');
    expect(await textOf("'0'", 'DECIMAL(2,2)')).toBe('0.00');
    expect(await textOf("'-0.5'", 'DECIMAL(1,1)')).toBe('-0.5');
    expect(await textOf("'0.123456789012345678'", 'DECIMAL(18,18)')).toBe('0.123456789012345678');
    expect(await textOf("'-0.1234567890123456789012345678901234567'", 'DECIMAL(37,37)')).toBe('-0.1234567890123456789012345678901234567');
    expect(await textOf("'0.12345678901234567890123456789012345678'", 'DECIMAL(38,38)')).toBe('0.12345678901234567890123456789012345678');
    expect(await textOf("'-0.00000000000000000000000000000000000001'", 'DECIMAL(38,38)')).toBe('-0.00000000000000000000000000000000000001');
    expect(await textOf("'-99999999999999999999999999999999999999'", 'DECIMAL(38,0)')).toBe('-99999999999999999999999999999999999999');
    expect(await textOf("'1.50'", 'DECIMAL(3,2)')).toBe('1.50');
    expect(await textOf('NULL', 'DECIMAL(2,2)')).toBeNull();
    expect(await textOf('NULL', 'DECIMAL(38,38)')).toBeNull();
    // Text stays as the person wrote it.
    expect(await textOf("'.25'", 'VARCHAR')).toBe('.25');
  });

  it('writes the zero inside LIST, STRUCT, MAP, UNION and ARRAY', async () => {
    expect(await textOf('[0.5, -0.25, NULL]', 'DECIMAL(2,2)[]')).toBe('[0.50, -0.25, NULL]');
    expect(await textOf("{'x': 0.05, 'y': 'a'}", 'STRUCT(x DECIMAL(2,2), y VARCHAR)')).toBe("{'x': 0.05, 'y': a}");
    expect(await textOf('MAP {0.5: 0.25}', 'MAP(DECIMAL(1,1), DECIMAL(2,2))')).toBe('{0.5=0.25}');
    expect(await textOf('union_value(k := 0.75::DECIMAL(2,2))', 'UNION(k DECIMAL(2,2))')).toBe('0.75');
    expect(await textOf('[0.5, 0.3]', 'DECIMAL(1,1)[2]')).toBe('[0.5, 0.3]');
  });

  it('is exact on every value of a large DECIMAL(4,4) column, and as fast as a plain cast', async () => {
    const values = 'SELECT CAST(i AS DECIMAL(5,0)) / 10000 - 0.9999 AS v FROM range(19999) t(i)';
    const typed = `SELECT CAST(v AS DECIMAL(4,4)) AS v FROM (${values})`;
    // Every value of DECIMAL(4,4), against text built from its integer digits, with no decimal text involved.
    const expected = "CASE WHEN v < 0 THEN '-' ELSE '' END || '0.' || lpad(CAST(abs(CAST(v * 10000 AS INTEGER)) AS VARCHAR), 4, '0')";
    const wrong = await engine.query(`SELECT count(*) AS n FROM (${typed}) WHERE ${textSql('v', 'DECIMAL(4,4)')} IS DISTINCT FROM ${expected}`);
    expect(Number(wrong.rows[0]!.n)).toBe(0);
    const big = 'SELECT CAST((i % 10000) AS DECIMAL(4,0)) / 10000 AS v FROM range(3000000) t(i)';
    const time = async (sql: string) => {
      const start = performance.now();
      await engine.query(sql);
      return performance.now() - start;
    };
    const plain = await time(`SELECT max(length(CAST(CAST(v AS DECIMAL(4,4)) AS VARCHAR))) FROM (${big})`);
    const fixed = await time(`SELECT max(length(${textSql('CAST(v AS DECIMAL(4,4))', 'DECIMAL(4,4)')})) FROM (${big})`);
    // Generous, so a busy machine doesn't fail it: the cast is a few times a plain one at most.
    expect(fixed).toBeLessThan(plain * 5 + 1000);
  });
});
