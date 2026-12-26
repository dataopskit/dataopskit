import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import {
  compareLists,
  groupValues,
  LIVE_BYTES,
  liveSized,
  MAX_INPUT_BYTES,
  MAX_ITEMS_PER_LIST,
  type CompareListsOptions,
} from './logic.ts';
import {
  buildSqlList,
  quoteSqlString,
  SNOWFLAKE_IN_LIMIT,
  SQL_LIST_DIALECTS,
  type SqlListOptions,
} from '@dataopskit/sql-list';
import { dat21Tool, DEFAULT_OPTIONS } from './tool.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

function opts(overrides: Partial<CompareListsOptions> = {}): CompareListsOptions {
  return { ...DEFAULT_OPTIONS, ...overrides };
}

function sqlOpts(overrides: Partial<SqlListOptions> = {}): SqlListOptions {
  return {
    dialect: 'snowflake',
    format: 'in',
    valueType: 'auto',
    deduplicate: true,
    skipNullLiterals: true,
    ...overrides,
  };
}

describe('DAT-21 compareLists', () => {
  it('compares exact values by default, preserving leading zeros, counting blanks/duplicates, and surfacing near-matches', () => {
    const res = compareLists({ listA: fixture('list-a.txt'), listB: fixture('list-b.txt') }, opts());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const out = res.output;

    expect(out.both).toEqual(['007', '100']);
    expect(out.onlyA).toEqual(['014', 'Alice', 'bob ', "O'Brien", 'NULL']);
    expect(out.onlyB).toEqual(['7', '200', 'alice', 'bob', 'C:\\exports\\q4']);
    expect(out.duplicatesA).toEqual([{ value: '100', count: 2 }]);
    expect(out.duplicatesB).toEqual([{ value: '200', count: 2 }]);
    expect(out.statsA).toMatchObject({ nonBlankLines: 8, blankLines: 2, uniqueCount: 7, duplicateExtraRows: 1 });
    expect(out.statsB).toMatchObject({ nonBlankLines: 8, blankLines: 1, uniqueCount: 7, duplicateExtraRows: 1 });
    expect(out.nearMatches).toEqual([
      { valueA: 'Alice', valueB: 'alice', reason: 'case' },
      { valueA: 'bob ', valueB: 'bob', reason: 'spaces' },
    ]);
    expect(out.activeRules).toEqual(['Exact case', 'Exact spaces']);
  });

  it('handles CRLF line endings, case-insensitive, and trim-whitespace options', () => {
    const input = { listA: 'Alice\r\n  bob \r\nCarol \r\n', listB: 'alice\r\nbob\r\nCAROL\r\n' };

    const exact = compareLists(input, opts());
    expect(exact.ok).toBe(true);
    if (!exact.ok) return;
    expect(exact.output.both).toEqual([]);
    expect(exact.output.nearMatches).toEqual([
      { valueA: 'Alice', valueB: 'alice', reason: 'case' },
      { valueA: '  bob ', valueB: 'bob', reason: 'spaces' },
      { valueA: 'Carol ', valueB: 'CAROL', reason: 'case-and-spaces' },
    ]);

    const loose = compareLists(input, opts({ ignoreCase: true, trimWhitespace: true }));
    expect(loose.ok).toBe(true);
    if (!loose.ok) return;
    expect(loose.output.both).toEqual(['Alice', 'bob', 'Carol']);
    expect(loose.output.onlyA).toEqual([]);
    expect(loose.output.onlyB).toEqual([]);
    expect(loose.output.nearMatchCount).toBe(0);
    expect(loose.output.activeRules).toEqual(['Case-insensitive', 'Trimmed surrounding spaces']);
  });

  it('warns on multi-column pastes (tabs and CSV) instead of guessing a column', () => {
    const tsv = compareLists({ listA: fixture('multi-column.tsv'), listB: '101\n102' }, opts());
    expect(tsv.ok).toBe(true);
    if (!tsv.ok) return;
    expect(tsv.diagnostics.some((d) => d.level === 'warning' && d.code === 'MULTI_COLUMN_DETECTED')).toBe(true);

    const csv = compareLists({ listA: '1,a,x\n2,b,y\n3,c,z', listB: '1\n2' }, opts());
    expect(csv.ok).toBe(true);
    if (!csv.ok) return;
    expect(csv.diagnostics.some((d) => d.level === 'warning' && d.code === 'MULTI_COLUMN_DETECTED')).toBe(true);
  });

  it('rejects empty inputs, oversized inputs, and lists exceeding the row limit', () => {
    const empty = compareLists({ listA: ' \n\r\n ', listB: '' }, opts());
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.diagnostics[0]?.code).toBe('EMPTY_INPUT');

    const oversized = compareLists({ listA: 'a'.repeat(MAX_INPUT_BYTES + 1), listB: 'b' }, opts());
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.diagnostics[0]?.code).toBe('INPUT_TOO_LARGE');

    const tooMany = compareLists({ listA: '1\n'.repeat(MAX_ITEMS_PER_LIST + 1), listB: '1' }, opts());
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) expect(tooMany.diagnostics[0]?.code).toBe('TOO_MANY_ITEMS');
  });

  it('handles large lists cleanly and tracks duplicates per SQL group', () => {
    const a = Array.from({ length: 18_000 }, (_, i) => String(i + 1)).join('\n');
    const b = '1\n2\n';
    const res = compareLists({ listA: a, listB: b }, opts({ sqlGroup: 'onlyA', sqlDialect: 'snowflake' }));
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.onlyA).toHaveLength(17_998);
    expect(res.output.sqlResult.resolvedType).toBe('number');
    expect(res.diagnostics.some((d) => d.code === 'IN_LIST_LIMIT_EXCEEDED')).toBe(false);
    expect(res.diagnostics.some((d) => d.code === 'LONG_IN_LIST')).toBe(true);
    expect(groupValues(res.output, 'onlyA')).toHaveLength(17_998);
  });

  it('runs the default tool sample through executeTool', async () => {
    const res = await executeTool(dat21Tool, dat21Tool.sample.input, dat21Tool.sample.options);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.both).toEqual(['007', 'ORD-1001', "O'Brien"]);
    expect(res.output.nearMatchCount).toBe(2);
    expect(res.output.sqlResult.skippedNulls).toBe(1);
    expect(res.output.sqlResult.removedDuplicates).toBe(1);
  });
});

describe('DAT-21 buildSqlList', () => {
  it('quotes strings according to each database lexical rule', () => {
    expect(quoteSqlString('postgres', "O'Brien")).toBe("'O''Brien'");
    expect(quoteSqlString('postgres', 'C:\\temp\\new')).toBe("'C:\\temp\\new'");

    expect(quoteSqlString('duckdb', "O'Brien")).toBe("'O''Brien'");
    expect(quoteSqlString('duckdb', 'C:\\temp\\new')).toBe("'C:\\temp\\new'");

    expect(quoteSqlString('snowflake', "O'Brien")).toBe("'O''Brien'");
    expect(quoteSqlString('snowflake', 'C:\\temp\\new')).toBe("'C:\\\\temp\\\\new'");

    expect(quoteSqlString('databricks', "O'Brien")).toBe("'O\\'Brien'");
    expect(quoteSqlString('databricks', 'C:\\temp\\new')).toBe("'C:\\\\temp\\\\new'");

    expect(quoteSqlString('bigquery', "O'Brien")).toBe("'O\\'Brien'");
    expect(quoteSqlString('bigquery', 'C:\\temp\\new')).toBe("'C:\\\\temp\\\\new'");
  });

  it('defaults to text when any value has a leading zero, skips NULLs/blanks with NOT IN warning, and deduplicates', () => {
    const leadingZero = buildSqlList(['007', '12', '007', '', 'NULL', 'null'], sqlOpts());
    expect(leadingZero.resolvedType).toBe('text');
    expect(leadingZero.leadingZeroForcedText).toBe(true);
    expect(leadingZero.sql).toBe("IN ('007', '12')");
    expect(leadingZero.skippedBlanks).toBe(1);
    expect(leadingZero.skippedNulls).toBe(2);
    expect(leadingZero.removedDuplicates).toBe(1);
    expect(leadingZero.diagnostics.some((d) => d.code === 'NULLS_SKIPPED' && d.message.includes('NOT IN'))).toBe(true);
    expect(leadingZero.diagnostics.some((d) => d.code === 'LEADING_ZERO_TEXT')).toBe(true);

    const nums = buildSqlList(['0', '42', '-7.5'], sqlOpts());
    expect(nums.resolvedType).toBe('number');
    expect(nums.sql).toBe('IN (0, 42, -7.5)');

    const badNum = buildSqlList(['10', 'abc', '20'], sqlOpts({ valueType: 'number' }));
    expect(badNum.sql).toBe('IN (10, 20)');
    expect(badNum.skippedNonNumeric).toBe(1);
    expect(badNum.diagnostics.some((d) => d.code === 'NON_NUMERIC_SKIPPED')).toBe(true);
  });

  it('emits VALUES tables for supported dialects and UNNEST for BigQuery, and warns past Snowflake IN limit', () => {
    for (const dialect of SQL_LIST_DIALECTS) {
      const res = buildSqlList(['a', 'b'], sqlOpts({ dialect, format: 'values' }));
      if (dialect === 'bigquery') {
        expect(res.sql).toContain("UNNEST(['a', 'b'])");
        expect(res.diagnostics.some((d) => d.code === 'BIGQUERY_UNNEST')).toBe(true);
      } else {
        expect(res.sql).toContain('VALUES');
      }
    }

    expect(SNOWFLAKE_IN_LIMIT).toBe(200_000);
    const tooLong = buildSqlList(
      Array.from({ length: SNOWFLAKE_IN_LIMIT + 1 }, (_, i) => String(i + 1)),
      sqlOpts({ dialect: 'snowflake', format: 'in' }),
    );
    expect(tooLong.diagnostics.some((d) => d.code === 'IN_LIST_LIMIT_EXCEEDED')).toBe(true);
  });

  it('executes generated DuckDB IN and VALUES SQL against NodeDuckDBEngine with quotes, backslashes, leading zeros, and NULLs', async () => {
    const engine = new NodeDuckDBEngine();
    await engine.ready();
    try {
      const vals = ['007', "O'Brien", 'C:\\exports\\q4', 'NULL'];
      const inSql = buildSqlList(vals, sqlOpts({ dialect: 'duckdb', format: 'in' }));
      const valSql = buildSqlList(vals, sqlOpts({ dialect: 'duckdb', format: 'values' }));

      await engine.query(`CREATE TABLE items (v VARCHAR)`);
      await engine.query(`INSERT INTO items VALUES ('007'), ('O''Brien'), ('C:\\exports\\q4'), ('other')`);

      const matchedIn = await engine.query(`SELECT v FROM items WHERE v ${inSql.sql} ORDER BY v`);
      expect(matchedIn.rows.map((r) => r.v)).toEqual(['007', 'C:\\exports\\q4', "O'Brien"]);

      const matchedVal = await engine.query(`SELECT v FROM (${valSql.sql}) AS q ORDER BY v`);
      expect(matchedVal.rows.map((r) => r.v)).toEqual(['007', 'C:\\exports\\q4', "O'Brien"]);
    } finally {
      await engine.close();
    }
  });

  it('keeps paired occurrences (min of A and B counts) for "both" when duplicates are kept, and deduplicates by comparison key', () => {
    // Neither list has duplicates: shared value appears once even when duplicates are kept.
    const single = compareLists(
      { listA: 'Alice\n', listB: 'alice\n' },
      opts({ ignoreCase: true, sqlGroup: 'both', sqlFormat: 'values', sqlDeduplicate: false }),
    );
    expect(single.ok).toBe(true);
    if (single.ok) {
      expect(single.output.both).toEqual(['Alice']);
      expect(single.output.sqlResult.itemCount).toBe(1);
      expect(single.output.sqlResult.removedDuplicates).toBe(0);
      expect(single.output.sqlResult.sql).toContain("('Alice')");
      expect(single.output.sqlResult.sql).not.toContain("('alice')");
    }

    // Repeated in both lists: min(3, 2) = 2 paired occurrences kept when sqlDeduplicate is false,
    // and collapsed to 1 (with 1 duplicate removed) when sqlDeduplicate is true.
    const repeatedInput = { listA: 'Alice\nALICE\nAlice\n', listB: 'alice\nalice\n' };
    const deduped = compareLists(
      repeatedInput,
      opts({ ignoreCase: true, sqlGroup: 'both', sqlFormat: 'values', sqlDeduplicate: true }),
    );
    expect(deduped.ok).toBe(true);
    if (deduped.ok) {
      expect(deduped.output.both).toEqual(['Alice']);
      expect(deduped.output.sqlResult.itemCount).toBe(1);
      expect(deduped.output.sqlResult.removedDuplicates).toBe(1);
      expect(deduped.output.sqlResult.sql).toContain("('Alice')");
      expect(deduped.output.sqlResult.sql).not.toContain("('ALICE')");
    }

    const keptAll = compareLists(
      repeatedInput,
      opts({ ignoreCase: true, sqlGroup: 'both', sqlFormat: 'values', sqlDeduplicate: false }),
    );
    expect(keptAll.ok).toBe(true);
    if (keptAll.ok) {
      expect(keptAll.output.both).toEqual(['Alice']);
      expect(keptAll.output.sqlResult.itemCount).toBe(2);
      expect(keptAll.output.sqlResult.removedDuplicates).toBe(0);
      expect(keptAll.output.sqlResult.sql).toContain("('Alice')");
      expect(keptAll.output.sqlResult.sql).toContain("('ALICE')");
    }
  });

  it('counts millions of near-match pairs in linear time while capping preview examples at 500', () => {
    // 12-letter base word gives 2^12 = 4,096 distinct case variants: 2,048 disjoint in A, 2,048 in B.
    const base = 'abcdefghijkl';
    const variant = (mask: number) =>
      Array.from(base, (ch, i) => ((mask >> i) & 1 ? ch.toUpperCase() : ch)).join('');
    const listA = Array.from({ length: 2048 }, (_, i) => variant(i)).join('\n');
    const listB = Array.from({ length: 2048 }, (_, i) => variant(2048 + i)).join('\n');

    const start = Date.now();
    const res = compareLists({ listA, listB }, opts({ ignoreCase: false, trimWhitespace: false }));
    const elapsedMs = Date.now() - start;

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.nearMatchCount).toBe(2048 * 2048);
    expect(res.output.nearMatches).toHaveLength(500);
    expect(elapsedMs).toBeLessThan(1500);
  });

  it('warns with exact count when SQL list values contain NUL characters without altering values', () => {
    const res = compareLists(
      { listA: 'a\0b\nc\n', listB: 'c\n' },
      opts({ sqlGroup: 'onlyA', sqlDialect: 'postgres', sqlFormat: 'in' }),
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      const warn = res.diagnostics.find((d) => d.code === 'NUL_CHARACTERS');
      expect(warn?.level).toBe('warning');
      expect(warn?.message).toContain('1 value');
      expect(res.output.sqlResult.sql).toContain("'a\0b'");
    }
  });
});

describe('liveSized: comparing as you type stops above 128 KiB of UTF-8, as the Limits box says', () => {
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

  it('counts bytes, not characters, over both lists together', () => {
    expect(LIVE_BYTES).toBe(131_072);
    expect(liveSized('', '')).toBe(true);
    for (const [char, size] of [['a', 1], ['é', 2], ['あ', 3], ['😀', 4]] as const) {
      // The most of this character that fits, topped up to exactly the limit.
      const most = char.repeat(Math.floor(LIVE_BYTES / size)) + 'a'.repeat(LIVE_BYTES % size);
      expect(bytes(most), char).toBe(LIVE_BYTES);
      expect(liveSized(most, ''), char).toBe(true);
      expect(liveSized('', most), char).toBe(true);
      expect(liveSized(most, 'a'), char).toBe(false);
      expect(liveSized(`${most}a`, ''), char).toBe(false);
      const half = char.repeat(Math.floor(LIVE_BYTES / 2 / size));
      expect(liveSized(half, half), char).toBe(true);
      expect(liveSized(half, `${half}${char}${char}`), char).toBe(false);
    }
  });

  it('pauses for 9,000 lines of Japanese, which are 63,000 characters but 153,000 bytes', () => {
    const list = Array.from({ length: 9_000 }, (_, i) => `ありがとう${i % 10}\n`).join('');
    expect([list.length, bytes(list)]).toEqual([63_000, 153_000]);
    expect(liveSized(list, 'x')).toBe(false);
  });
});
