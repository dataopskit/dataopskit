import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import {
  analyzeDuplicates,
  DEFAULT_OPTIONS,
  exportDuplicateResult,
  importSource,
  prepareFile,
  releaseTable,
  type DuplicateOptions,
  type DuplicateReport,
} from './logic.ts';
import { SAMPLE_CSV, SAMPLE_FILE_NAME, SAMPLE_OPTIONS } from './tool.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

describe('DAT-22 Duplicate Finder (DuckDB)', () => {
  const engine = new NodeDuckDBEngine();

  beforeAll(async () => {
    await engine.ready();
  });

  afterAll(async () => {
    await engine.close();
  });

  async function runOn(
    name: string,
    bytes: Uint8Array,
    overrides: Partial<DuplicateOptions> = {},
  ): Promise<DuplicateReport> {
    const input = { name, bytes };
    const prep = await prepareFile(input);
    if (!prep.ok) throw new Error(JSON.stringify(prep.diagnostics));
    const imp = await importSource(engine, input, prep.prepared);
    if (!imp.ok) throw new Error(JSON.stringify(imp.diagnostics));
    const res = await analyzeDuplicates(engine, imp.table, { ...DEFAULT_OPTIONS, ...overrides });
    if (!res.ok) throw new Error(JSON.stringify(res.diagnostics));
    return res.report;
  }

  it('finds exact copies and exports both repeated and deduplicated CSV', async () => {
    const report = await runOn('exact-copies.csv', fixture('exact-copies.csv'), {
      keys: ['id'],
      keepRule: 'first',
    });
    expect(report).toMatchObject({
      totalRows: 3,
      duplicateGroups: 1,
      duplicateRows: 2,
      extraRows: 1,
      keptRows: 2,
      conflictingGroups: 0,
    });
    expect(report.groups[0]?.hasConflicts).toBe(false);

    const repeated = await exportDuplicateResult(engine, report, 'repeated', 'csv');
    expect(repeated.ok).toBe(true);
    if (repeated.ok) {
      const text = new TextDecoder().decode(repeated.file.bytes);
      expect(text.trim().split('\n')).toHaveLength(3); // header + 2 rows
    }

    const dedup = await exportDuplicateResult(engine, report, 'deduplicated', 'csv');
    expect(dedup.ok).toBe(true);
    if (dedup.ok) {
      const text = new TextDecoder().decode(dedup.file.bytes);
      expect(text.trim().split('\n')).toHaveLength(3); // header + 2 surviving rows
    }
    await releaseTable(engine, report.table);
  });

  it('flags conflicting non-key values and reports ties on max/min keep rules', async () => {
    const report = await runOn('conflicting-values.csv', fixture('conflicting-values.csv'), {
      keys: ['id'],
      keepRule: 'max',
      orderColumn: 'updated_at',
    });
    expect(report.duplicateGroups).toBe(2);
    expect(report.conflictingGroups).toBe(1);
    expect(report.tiesCount).toBe(1); // id=2 has two identical updated_at rows
    expect(report.diagnostics.some((d) => d.code === 'CONFLICTING_DUPLICATES')).toBe(true);
    expect(report.diagnostics.some((d) => d.code === 'KEEP_RULE_TIES')).toBe(true);

    const id1 = report.groups.find((g) => String(g.keyValues.id) === '1');
    expect(id1?.differingColumns).toEqual(['status', 'updated_at']);

    // Deduplicated with max(updated_at) keeps id=1 status='paid' (2026-01-05)
    const dedup = await exportDuplicateResult(engine, report, 'deduplicated', 'csv');
    expect(dedup.ok).toBe(true);
    if (dedup.ok) {
      const text = new TextDecoder().decode(dedup.file.bytes);
      expect(text).toContain('1,paid,2026-01-05');
      expect(text).not.toContain('1,pending,2026-01-01');
    }
    await releaseTable(engine, report.table);
  });

  it('supports composite keys and whole-row mode', async () => {
    const composite = await runOn('composite-keys.csv', fixture('composite-keys.csv'), {
      keys: ['region', 'order_id'],
      keepRule: 'last',
    });
    expect(composite).toMatchObject({ duplicateGroups: 1, duplicateRows: 2, conflictingGroups: 1 });
    expect(composite.groups[0]?.differingColumns).toEqual(['amount']);

    const wholeRow = await analyzeDuplicates(engine, composite.table, {
      ...DEFAULT_OPTIONS,
      keyMode: 'whole-row',
      keys: [],
    });
    expect(wholeRow.ok).toBe(true);
    if (wholeRow.ok) {
      // All 4 rows differ when amount is included in the key.
      expect(wholeRow.report.duplicateGroups).toBe(0);
    }
    await releaseTable(engine, composite.table);
  });

  it('respects NULL key equality vs distinctness', async () => {
    const eq = await runOn('null-keys.csv', fixture('null-keys.csv'), { keys: ['id'], nulls: 'equal' });
    expect(eq).toMatchObject({ duplicateGroups: 1, duplicateRows: 2, nullKeyRows: 2, keptRows: 2 });
    expect(eq.diagnostics.some((d) => d.code === 'NULL_KEYS')).toBe(true);

    const dist = await analyzeDuplicates(engine, eq.table, { ...DEFAULT_OPTIONS, keys: ['id'], nulls: 'distinct' });
    expect(dist.ok).toBe(true);
    if (dist.ok) {
      expect(dist.report).toMatchObject({ duplicateGroups: 0, duplicateRows: 0, nullKeyRows: 2, keptRows: 3 });
    }
    await releaseTable(engine, eq.table);
  });

  it('reports zero duplicates cleanly when all keys are unique', async () => {
    const report = await runOn('no-duplicates.csv', fixture('no-duplicates.csv'), { keys: ['id'] });
    expect(report).toMatchObject({ totalRows: 3, duplicateGroups: 0, extraRows: 0, keptRows: 3 });
    await releaseTable(engine, report.table);
  });

  it('compares text keys exactly by default and warns on case/space near-matches', async () => {
    const report = await runOn('near-matches.csv', fixture('near-matches.csv'), { keys: ['code'] });
    expect(report.duplicateGroups).toBe(0);
    expect(report.nearMatchGroups).toBe(2);
    expect(report.diagnostics.some((d) => d.code === 'NEAR_MATCH_KEYS')).toBe(true);
    expect(report.nearMatchExamples.map((e) => e.normalized)).toEqual(['cust-10', 'cust-20']);
    await releaseTable(engine, report.table);
  });

  it('runs the bundled sample CSV with expected counts', async () => {
    const report = await runOn(SAMPLE_FILE_NAME, new TextEncoder().encode(SAMPLE_CSV), SAMPLE_OPTIONS);
    // Repeated order_id: 1001 (2 identical), 1002 (2 conflicting), NULL (2 conflicting updated_at).
    expect(report).toMatchObject({
      totalRows: 10,
      duplicateGroups: 3,
      duplicateRows: 6,
      extraRows: 3,
      keptRows: 7,
      conflictingGroups: 2,
      nullKeyRows: 2,
    });
    await releaseTable(engine, report.table);
  });
});
