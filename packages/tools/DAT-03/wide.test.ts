/**
 * Wide files: the preview draws at most PREVIEW_CELLS values, so a file with hundreds of columns
 * shows fewer records instead of filling the page with hundreds of thousands of elements. The row
 * count, downloads and queries still cover every record.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { dat03Tool } from './tool.ts';
import { importFile, INPUT_SQL, PREVIEW_CELLS, PREVIEW_ROWS, previewRows, releaseTable, rowsWithinCells } from './logic.ts';
import { exportInput } from './export.ts';

const enc = new TextEncoder();
let engine: NodeDuckDBEngine;

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
}, 60_000);

afterAll(async () => {
  await engine.close();
});

/** `columns` columns of whole numbers, text and decimals, and `rows` records numbered from 0 in the first column. */
function wideCsv(columns: number, rows: number): Uint8Array {
  const lines = [Array.from({ length: columns }, (_, c) => `col_${c + 1}`).join(',')];
  for (let r = 0; r < rows; r += 1) {
    lines.push(Array.from({ length: columns }, (_, c) => (c === 0 ? String(r) : c % 3 === 1 ? `t${r}` : c % 3 === 2 ? `${r}.5` : String(c))).join(','));
  }
  return enc.encode(`${lines.join('\n')}\n`);
}

describe('rowsWithinCells', () => {
  it('keeps every row up to the budget, then as many whole rows as fit, and never none', () => {
    expect(rowsWithinCells(10, 100, 10_000)).toBe(100);
    expect(rowsWithinCells(100, 100, 10_000)).toBe(100);
    expect(rowsWithinCells(101, 100, 10_000)).toBe(99);
    expect(rowsWithinCells(600, 100, 10_000)).toBe(16);
    expect(rowsWithinCells(1000, 100, 10_000)).toBe(10);
    expect(rowsWithinCells(25_000, 100, 10_000)).toBe(1);
    expect(rowsWithinCells(600, 5, 10_000)).toBe(5);
    expect(rowsWithinCells(600, 0, 10_000)).toBe(0);
    expect(rowsWithinCells(0, 100, 10_000)).toBe(100);
  });

  it('gives the preview 100 records up to 100 columns', () => {
    expect(PREVIEW_ROWS).toBe(100);
    expect(PREVIEW_CELLS).toBe(10_000);
  });
});

describe('the preview of a wide file', () => {
  for (const [columns, shown] of [
    [10, 100],
    [100, 100],
    [600, 16],
    [1000, 10],
  ] as const) {
    it(`${columns} columns: the first ${shown} records, every one counted`, async () => {
      const result = await executeTool(dat03Tool, { name: 'wide.csv', bytes: wideCsv(columns, 150) }, { delimiter: 'auto' }, { engine });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.output.rowCount).toBe(150);
      expect(result.output.schema).toHaveLength(columns);
      expect(result.output.sampleCount).toBe(shown);
      expect(result.output.sample).toHaveLength(shown);
      expect(result.output.sample.every((row) => row.length === columns)).toBe(true);
      // In file order, from the first record.
      expect(result.output.sample.map((row) => row[0])).toEqual(Array.from({ length: shown }, (_, r) => String(r)));
      expect(shown * columns).toBeLessThanOrEqual(PREVIEW_CELLS);
    });
  }

  it('shows every record of a wide file shorter than its limit', async () => {
    const outcome = await importFile(engine, { name: 'short.csv', bytes: wideCsv(600, 5) });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(await previewRows(engine, outcome.table)).toHaveLength(5);
    await releaseTable(engine, outcome.table);
  });

  it('downloads and queries still read every record of a 600-column file', async () => {
    const outcome = await importFile(engine, { name: 'wide.csv', bytes: wideCsv(600, 150) });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(await previewRows(engine, outcome.table)).toHaveLength(16);
    const saved = await exportInput(engine, outcome.table, 'csv');
    expect(saved.ok && saved.file.rows).toBe(150);
    expect(saved.ok && new TextDecoder().decode(saved.file.bytes).trimEnd().split('\n')).toHaveLength(151);
    const counted = await engine.query(`SELECT count(*) AS n, max(col_1) AS last FROM ${INPUT_SQL}`, { maxRows: 1 });
    expect([String(counted.rows[0]!.n), String(counted.rows[0]!.last)]).toEqual(['150', '149']);
    await releaseTable(engine, outcome.table);
  });
});
