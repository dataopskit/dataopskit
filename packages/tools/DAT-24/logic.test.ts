import { afterAll, describe, expect, it } from 'vitest';
import { defaults, sqlFor, summarize } from './logic.ts';
import { importFile, releaseTable, rowsSql, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { quoteIdent as q } from '@dataopskit/tool-dat-03/types';
const table = {
  ordinal: 'row',
  columns: ['id', 'valid_from', 'valid_to', 'is_current', 'a"b'].map((name) => ({
    name,
    type: { kind: 'scalar', name: 'DATE' },
  })),
} as ImportedTable;
it('quotes identifiers and handles closed days', () => {
  const sql = sqlFor(table, { ...defaults, keys: ['a"b'], inclusive: true });
  expect(sql).toContain('"a""b"');
  expect(sql).toContain("INTERVAL '1' DAY");
  expect(sql).toContain('<= frontier');
});
it('refuses invalid dates and aliased selections', () => {
  expect(() => sqlFor(table, { ...defaults, sentinel: '2025-02-29' })).toThrow();
  expect(() => sqlFor(table, { ...defaults, to: 'id' })).toThrow();
});
it('counts current problems once per key and retains all rows', () => {
  const rows = [
    { gid: 1, current_issue: 'No current' },
    { gid: 1, current_issue: 'No current', interval_issue: 'Gap' },
    { gid: 2 },
  ];
  const r = summarize(rows, ['id'], defaults);
  expect(r.counts.get('No current')).toBe(1);
  expect(r.problems).toBe(2);
  expect(r.ranked).toHaveLength(1);
});
it('reports a file-wide marker warning without tagging healthy keys', () => {
  const r = summarize(
    [
      { gid: 1, mixed_markers: true },
      { gid: 2, mixed_markers: true },
    ],
    ['id'],
    defaults,
  );
  expect(r.mixedMarkers).toBe(true);
  expect(r.problems).toBe(0);
  expect(r.ranked).toEqual([]);
});

import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { dat24Tool } from './tool.ts';
it('shows decimal keys and values between -1 and 1 with their zero', async () => {
  // DuckDB casts DECIMAL(2,2) 0.25 to the text ".25".
  const engine = new NodeDuckDBEngine();
  const bytes = new TextEncoder().encode(
    [
      'id,rate,valid_from,valid_to,is_current',
      '0.25,0.10,2025-01-01 00:00:00,2025-01-30 00:00:00,N',
      '0.25,-0.05,2025-02-01 00:00:00,,Y',
    ].join('\n'),
  );
  try {
    const r = await dat24Tool.run({ name: 'history.csv', bytes }, defaults, { engine, signal: new AbortController().signal });
    if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
    const versions = r.output.ranked[0]!.versions;
    expect(versions.map((v) => v.key)).toEqual(['["0.25"]', '["0.25"]']);
    expect(versions.map((v) => v.values.slice(0, 2))).toEqual([
      ['0.25', '0.10'],
      ['0.25', '-0.05'],
    ]);
  } finally {
    await engine.close();
  }
});

it('runs closed windows against DuckDB without hiding a real gap or flagging healthy open rows', async () => {
  const engine = new NodeDuckDBEngine();
  const bytes = new TextEncoder().encode(
    [
      'id,valid_from,valid_to,is_current',
      'A,2025-01-01 00:00:00,2025-01-31 23:59:59,N',
      'A,2025-02-01 00:00:00,,Y',
      'B,2025-01-01 00:00:00,2025-01-31 23:59:58,N',
      'B,2025-02-01 00:00:00,9999-12-31 00:00:00,Y',
    ].join('\n'),
  );
  try {
    const r = await dat24Tool.run(
      { name: 'history.csv', bytes },
      { ...defaults, inclusive: true },
      { engine, signal: new AbortController().signal },
    );
    if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
    expect(r.output.mixedMarkers).toBe(true);
    expect(r.output.problems).toBe(1);
    expect(r.output.counts.get('Gap')).toBe(1);
  } finally {
    await engine.close();
  }
});

it('keeps day steps for closed date ranges even when one unreadable date makes the column VARCHAR', async () => {
  const engine = new NodeDuckDBEngine();
  const bytes = new TextEncoder().encode(
    [
      'id,valid_from,valid_to,is_current',
      'A,2025-01-01,2025-01-31,false',
      'A,2025-02-01,,true',
      'B,not-a-date,2025-01-31,false',
      'B,2025-02-01,,true',
    ].join('\n'),
  );
  try {
    const r = await dat24Tool.run(
      { name: 'history.csv', bytes },
      { ...defaults, inclusive: true },
      { engine, signal: new AbortController().signal },
    );
    if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
    expect(r.output.counts.get('Invalid date')).toBe(1);
    expect(r.output.counts.get('Gap')).toBeUndefined();
    expect(r.output.problems).toBe(1);
    expect(r.output.sql).toContain("INTERVAL '1' DAY");
    expect(r.output.draft).toContain("INTERVAL '1' DAY");
  } finally {
    await engine.close();
  }
});

it('keeps day steps when the open end is written as a timestamp on the sentinel day', async () => {
  const engine = new NodeDuckDBEngine();
  const bytes = new TextEncoder().encode(
    [
      'id,valid_from,valid_to,is_current',
      'A,2025-01-01,2025-01-31,false',
      'A,2025-02-01,9999-12-31 00:00:00,true',
      'B,not-a-date,2025-01-31,false',
      'B,2025-02-01,,true',
      'C,2025-01-01,2025-01-31,false',
      'C,2025-02-01, infinity ,true',
    ].join('\n'),
  );
  try {
    const r = await dat24Tool.run(
      { name: 'history.csv', bytes },
      { ...defaults, inclusive: true },
      { engine, signal: new AbortController().signal },
    );
    if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
    expect(Object.fromEntries(r.output.counts)).toEqual({ 'Invalid date': 1 });
    expect(r.output.sql).toContain("INTERVAL '1' DAY");
    expect(r.output.countsDays).toBe(true);
  } finally {
    await engine.close();
  }
});

it('still uses timestamp precision when a VARCHAR column contains timestamps plus an unreadable value', async () => {
  const engine = new NodeDuckDBEngine();
  const bytes = new TextEncoder().encode(
    [
      'id,valid_from,valid_to,is_current',
      'A,2025-01-01 00:00:00,2025-01-31 23:59:58,false',
      'A,2025-02-01 00:00:00,,true',
      'B,not-a-date,2025-01-31 23:59:59,false',
      'B,2025-02-01 00:00:00,,true',
    ].join('\n'),
  );
  try {
    const r = await dat24Tool.run(
      { name: 'history.csv', bytes },
      { ...defaults, inclusive: true, precision: 'second' },
      { engine, signal: new AbortController().signal },
    );
    if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
    expect(r.output.counts.get('Invalid date')).toBe(1);
    expect(r.output.counts.get('Gap')).toBe(1);
    expect(r.output.sql).toContain("INTERVAL '1' SECOND");
    expect(r.output.countsDays).toBe(false);
  } finally {
    await engine.close();
  }
});

// PostgreSQL writes `infinity` for "no end" and `-infinity` for "no start". Each case runs the
// generated SQL in DuckDB for a text column (CSV) and DATE, TIMESTAMP and TIMESTAMPTZ columns (Parquet).
describe('PostgreSQL infinity dates', () => {
  const engine = new NodeDuckDBEngine();
  afterAll(() => engine.close());
  const signal = new AbortController().signal;
  const kinds = ['VARCHAR', 'DATE', 'TIMESTAMP', 'TIMESTAMPTZ'] as const;
  type Kind = (typeof kinds)[number];
  async function file(kind: Kind, lines: string[]) {
    const csv = 'id,valid_from,valid_to,is_current\n' + lines.join('\n') + '\n';
    if (kind === 'VARCHAR') return { name: 'history.csv', bytes: new TextEncoder().encode(csv) };
    const cell = (v: string) => (v.trim() === '' ? 'NULL' : "'" + v.trim() + "'::" + kind);
    const rows = lines.map((line) => {
      const [id, from, to, flag] = line.split(',');
      return `('${id}', ${cell(from!)}, ${cell(to!)}, ${flag === 'true'})`;
    });
    const select = `SELECT * FROM (VALUES ${rows.join(', ')}) v(id, valid_from, valid_to, is_current)`;
    return { name: 'history.parquet', bytes: (await engine.exportQuery(select, 'parquet')).bytes };
  }
  async function check(kind: Kind, lines: string[], options: Partial<typeof defaults> = {}) {
    const input = await file(kind, lines);
    const r = await dat24Tool.run(input, { ...defaults, ...options }, { engine, signal });
    if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
    const table = (await importFile(engine, input, { signal })) as { ok: true; table: ImportedTable };
    expect(table.table.columns.find((c) => c.name === 'valid_to')?.type).toEqual({ kind: 'scalar', name: kind });
    await releaseTable(engine, table.table);
    const byRow = new Map(r.output.ranked.flatMap((g) => g.versions).map((v) => [v.id, v]));
    return { ...r.output, issues: (row: number) => byRow.get(String(row))?.issues ?? [] };
  }
  const history = [
    'h,2024-01-01,2024-06-01,false',
    'h,2024-06-01,infinity,true',
    'o,2024-01-01,2024-03-01,false',
    'o,2024-02-01,infinity,true',
    'g,2024-01-01,2024-03-01,false',
    'g,2024-04-01,infinity,true',
    'm,2024-01-01,infinity,true',
    'm,2024-06-01,infinity,true',
    's,-infinity,2024-01-01,false',
    's,2024-01-01,infinity,true',
    'x,infinity,2025-01-01,false',
    'y,infinity,infinity,true',
    'z,2024-01-01,-infinity,false',
    'z,2024-02-01,infinity,true',
  ];
  it.each(kinds)('reads the healthy PostgreSQL history as healthy (%s)', async (kind) => {
    const r = await check(kind, ['1,2024-01-01,2024-06-01,false', '1,2024-06-01,infinity,true', '2,2024-01-01,infinity,true']);
    expect(r.problems).toBe(0);
    expect(r.mixedMarkers).toBe(false);
    expect(r.markers).toEqual(['infinity']);
  });
  it.each(kinds)('treats infinity as an open end and still finds real problems (%s)', async (kind) => {
    const r = await check(kind, history);
    expect(r.issues(2)).toEqual([]);
    expect(r.issues(4)).toEqual(['Overlap']);
    expect(r.issues(6)).toEqual(['Gap']);
    expect(r.issues(7)).toEqual(['Multiple current']);
    expect(r.issues(8)).toEqual(['Overlap', 'Multiple current']);
    expect(r.issues(9)).toEqual([]);
    expect(r.issues(10)).toEqual([]);
    expect(r.issues(11)).toEqual(['Inverted or empty', 'No current']);
    expect(r.issues(12)).toEqual(['Inverted or empty']);
    expect(r.issues(13)).toEqual(['Inverted or empty']);
    expect(r.issues(14)).toEqual([]);
    expect(Object.fromEntries(r.counts)).toEqual({
      Overlap: 2,
      Gap: 1,
      'Multiple current': 1,
      'Inverted or empty': 3,
      'No current': 1,
    });
    expect(r.problems).toBe(7);
    // The timeline: open ends run to the right edge, a -infinity start from the left edge.
    const versions = r.ranked.flatMap((g) => g.versions);
    const open = versions.find((v) => v.id === '8')!;
    expect(open.open).toBe(true);
    expect(open.end).toBe('infinity');
    expect(Number.isFinite(open.startMs)).toBe(true);
    // Download and table show the imported text, as PostgreSQL wrote it.
    expect(open.values[2]).toBe('infinity');
  });
  it.each(kinds)('draws a -infinity start from the left edge (%s)', async (kind) => {
    const r = await check(kind, ['s,-infinity,2024-01-01,false', 's,2024-01-01,infinity,false']);
    const [first, second] = r.ranked[0]!.versions;
    expect(first!.openStart).toBe(true);
    expect(first!.open).toBe(false);
    expect(Number.isFinite(first!.endMs)).toBe(true);
    expect(second!.open).toBe(true);
    expect(second!.issues).toEqual(['No current', 'Flag mismatch']);
  });
  it.each(kinds)('notes a mix of empty, far-future and infinity ends (%s)', async (kind) => {
    const r = await check(kind, ['a,2024-01-01,,true', 'b,2024-01-01,9999-12-31,true', 'c,2024-01-01,infinity,true']);
    expect(r.problems).toBe(0);
    expect(r.mixedMarkers).toBe(true);
    expect(r.markers).toEqual(['NULL', '9999-12-31', 'infinity']);
    const two = await check(kind, ['a,2024-01-01,,true', 'c,2024-01-01,infinity,true']);
    expect(two.mixedMarkers).toBe(true);
    expect(two.markers).toEqual(['NULL', 'infinity']);
  });
  it.each(kinds)('keeps inclusive ranges right when infinity is present (%s)', async (kind) => {
    const r = await check(
      kind,
      ['d,2024-01-01,2024-01-31,false', 'd,2024-02-01,infinity,true', 'e,2024-01-01,2024-02-01,false', 'e,2024-02-01,infinity,true'],
      { inclusive: true },
    );
    expect(r.issues(4)).toEqual(['Overlap']);
    // Dates step by a day; real timestamps by the chosen precision, so a whole day is a gap.
    expect(r.issues(2)).toEqual(kind === 'VARCHAR' || kind === 'DATE' ? [] : ['Gap']);
  });
  it('reads infinity in any case and with spaces around it, like DuckDB', async () => {
    const r = await check('VARCHAR', [
      'k,2024-01-01," Infinity ",true',
      'l,2024-01-01,INFINITY,true',
      'n, -Infinity ,2024-01-01,false',
      'n,2024-01-01,infinity,true',
      'p,2024-01-01,inf,true',
    ]);
    expect(r.problems).toBe(0);
    expect(r.keys).toBe(4);
    const plus = await check('VARCHAR', ['q,2024-01-01,+infinity,true']);
    expect(plus.issues(1)).toEqual(['Invalid date', 'Flag mismatch']);
  });
  it.each(kinds)('runs the warehouse draft in DuckDB with the same findings (%s)', async (kind) => {
    const input = await file(kind, history);
    const r = await dat24Tool.run(input, defaults, { engine, signal });
    if (!r.ok) throw Error(JSON.stringify(r.diagnostics));
    const loaded = await importFile(engine, input, { signal });
    if (!loaded.ok) throw Error('import');
    const t = loaded.table;
    try {
      await engine.query(
        `CREATE OR REPLACE TEMP VIEW history_table AS SELECT *, ${q(t.ordinal)} AS source_row_id FROM ${rowsSql(t)}`,
        { signal },
      );
      const draft = await engine.query(r.output.draft, { signal, maxRows: 100 });
      const local = await engine.query(r.output.sql, { signal, maxRows: 100 });
      const pick = (rows: Record<string, unknown>[]) =>
        rows.map((row) => [String(row.row_id), row.interval_issue, row.current_issue, row.flag_issue, row.unbounded]);
      expect(pick(draft.rows)).toEqual(pick(local.rows));
      expect(draft.rows.filter((row) => row.interval_issue || row.current_issue || row.flag_issue)).toHaveLength(7);
    } finally {
      await engine.query('DROP VIEW IF EXISTS history_table', { signal });
      await releaseTable(engine, t);
    }
  });
});
