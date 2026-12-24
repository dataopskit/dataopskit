import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryEngine } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { importFile, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { COLUMN_BATCH, columnHistograms, MAX_SHAPE_COLUMNS, profileTable, type ColumnProfile } from './logic.ts';

// Files with hundreds of columns. One query over all of them ran out of the engine's 1 GB at
// about 450 columns, even with three rows: DuckDB sets aside 2 MiB for each distinct count.
const enc = new TextEncoder();
let engine: NodeDuckDBEngine;

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
}, 60_000);

afterAll(async () => {
  await engine.close();
});

type Kind = 'text' | 'number' | 'mixed';
const isText = (kind: Kind, c: number) => kind === 'text' || (kind === 'mixed' && c % 2 === 0);

/** Column c holds "a<c>" and "b<c>", or c, c + 1 and NULL, repeated every four rows. */
function wideCsv(columns: number, rows: number, kind: Kind): Uint8Array {
  const lines = [Array.from({ length: columns }, (_, c) => `c${c}`).join(',')];
  for (let r = 0; r < rows; r += 1) {
    lines.push(Array.from({ length: columns }, (_, c) => (isText(kind, c) ? `${r % 4 === 1 ? 'b' : 'a'}${c}` : ['', c, c + 1, c + 1][(r + 1) % 4])).join(','));
  }
  return enc.encode(`${lines.join('\n')}\n`);
}

/** What column c's profile must say for `rows` rows, a multiple of four. */
function expected(c: number, rows: number, kind: Kind): Partial<ColumnProfile> {
  const quarter = rows / 4;
  if (isText(kind, c)) {
    return { missing: 0, empty: 0, distinct: 2, top: [[`a${c}`, 3 * quarter], [`b${c}`, quarter]], min: `a${c}`, max: `b${c}`, mean: null, median: null, stddev: null };
  }
  const n = 3 * quarter;
  return {
    missing: quarter,
    empty: 0,
    distinct: 2,
    top: [[String(c + 1), 2 * quarter], [String(c), quarter]], // BIGINT, kept exact as text
    min: String(c),
    max: String(c + 1),
    mean: `${c}.666667`,
    median: String(c + 1),
    // Values c and c + 1, a third and two thirds of n: the variance is (2n/9) / (n − 1).
    stddev: String(Number(Math.sqrt((2 * n) / 9 / (n - 1)).toFixed(6))),
  };
}

async function open(columns: number, rows: number, kind: Kind = 'mixed'): Promise<ImportedTable> {
  const imported = await importFile(engine, { name: 'wide.csv', bytes: wideCsv(columns, rows, kind) }, { delimiter: 'auto' });
  if (!imported.ok) throw new Error(JSON.stringify(imported.diagnostics));
  return imported.table;
}

/** The engine, with every query passing through `before` first. */
const watched = (before: (sql: string) => void): QueryEngine => ({
  registerFile: (name, data) => engine.registerFile(name, data),
  query: async (sql, opts) => {
    before(sql);
    return engine.query(sql, opts);
  },
});

describe('files with hundreds of columns', () => {
  const cases: [columns: number, rows: number, kind: Kind][] = [
    [400, 4, 'mixed'],
    [500, 4, 'text'],
    [500, 4, 'number'],
    [600, 4, 'mixed'],
    [1000, 4, 'mixed'],
    [500, 2000, 'mixed'],
  ];
  for (const [columns, rows, kind] of cases) {
    it(`profiles every one of ${columns} ${kind} columns over ${rows} rows`, async () => {
      const { output, diagnostics } = await profileTable(engine, await open(columns, rows, kind));
      expect(diagnostics).toEqual([]);
      expect(output.rows).toBe(rows);
      expect(Object.keys(output.columns)).toEqual(Array.from({ length: columns }, (_, c) => `c${c}`));
      for (let c = 0; c < columns; c += 1) expect(output.columns[`c${c}`], `column c${c}`).toEqual(expected(c, rows, kind));
    }, 60_000);
  }

  it('never counts distinct values for more than one batch of columns in a query, and reads the table, not the view', async () => {
    const table = await open(COLUMN_BATCH * 3 + 1, 4);
    const queries: string[] = [];
    const engineSeen = watched((sql) => queries.push(sql));
    await profileTable(engineSeen, table);
    const distinct = queries.map((sql) => sql.split('count(DISTINCT').length - 1).filter((n) => n > 0);
    expect(distinct).toEqual([COLUMN_BATCH, COLUMN_BATCH, COLUMN_BATCH, 1]);
    // The view "input" costs time for each of the file's columns in every query.
    expect(queries.filter((sql) => /FROM "input"/.test(sql))).toEqual([]);
  });

  it('draws the first shapes in batches too', async () => {
    const table = await open(MAX_SHAPE_COLUMNS + 20, 4, 'number');
    const queries: string[] = [];
    const shapes = await columnHistograms(watched((sql) => queries.push(sql)), table);
    expect(Object.keys(shapes)).toEqual(Array.from({ length: MAX_SHAPE_COLUMNS }, (_, c) => `c${c}`));
    for (const [c, shape] of Object.values(shapes).entries()) {
      expect(shape, `column c${c}`).toMatchObject({ kind: 'bins', values: 3, bins: [{ x0: c, count: 1 }, { x0: c + 1, count: 2 }] });
    }
    expect(Math.max(...queries.map((sql) => sql.split('GROUP BY ALL').length - 1))).toBeLessThanOrEqual(COLUMN_BATCH);
  });

  it('reports each finished column', async () => {
    const seen: [number, number][] = [];
    await profileTable(engine, await open(40, 4), undefined, { onProgress: (done, total) => seen.push([done, total]) });
    expect(seen).toEqual(Array.from({ length: 40 }, (_, i) => [i + 1, 40]));
  });

  it('stops before the next query, returns nothing, and profiles in full afterwards', async () => {
    const table = await open(100, 4);
    const stop = new AbortController();
    let late = 0;
    const run = profileTable(
      watched(() => void (late += stop.signal.aborted ? 1 : 0)),
      table,
      undefined,
      { stop: stop.signal, onProgress: (done) => done === 40 && stop.abort() },
    );
    await expect(run).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(late).toBe(0);
    await expect(columnHistograms(engine, table, undefined, { stop: stop.signal })).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(Object.keys((await profileTable(engine, table)).output.columns)).toHaveLength(100);
  });

  it('stops when its file is replaced', async () => {
    const session = new AbortController();
    const table = { ...(await open(100, 4)), sessionSignal: session.signal };
    let after = 0;
    const run = profileTable(
      watched(() => void (after += session.signal.aborted ? 1 : 0)),
      table,
      undefined,
      { onProgress: (done) => done === 10 && session.abort() },
    );
    await expect(run).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(after).toBe(0);
  });

  it('fails as a whole when a later batch fails, and profiles in full afterwards', async () => {
    const table = await open(100, 4);
    let batch = 0;
    const failing = watched((sql) => {
      if (sql.includes('count(DISTINCT') && (batch += 1) === 3) throw new Error('Out of Memory Error: failed to allocate data');
    });
    await expect(profileTable(failing, table)).rejects.toThrow('Out of Memory');
    expect(Object.keys((await profileTable(engine, table)).output.columns)).toHaveLength(100);
  });

  it('names ten columns in a warning, then counts the rest', async () => {
    const values = (v: string) => Array.from({ length: 14 }, () => v).join(',');
    const bytes = enc.encode(`${Array.from({ length: 14 }, (_, c) => `f${c}`).join(',')}\n${values('1.5e0')}\n${values('2.5e0')}\n`);
    const imported = await importFile(engine, { name: 'f.csv', bytes });
    if (!imported.ok) throw new Error('import failed');
    await engine.query(`UPDATE "__dok_rows" SET ${Array.from({ length: 14 }, (_, c) => `f${c} = 'NaN'::DOUBLE`).join(', ')} WHERE f0 = 1.5`);
    const { diagnostics } = await profileTable(engine, imported.table);
    const warning = diagnostics.find((d) => d.code === 'NON_FINITE_VALUES')!.message;
    expect(warning).toContain('"f0" (1), ');
    expect(warning).toContain('"f9" (1) and 4 more columns are left out');
    expect(warning).not.toContain('f10');
  });
});
