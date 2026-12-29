import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import {
  analyzeDuplicates,
  DEFAULT_OPTIONS,
  duplicateEngineDiagnostic,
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

  it('exports formula-like names and values unchanged', async () => {
    const report = await runOn('formulas.csv', new TextEncoder().encode('id,=note\n1,=1+1\n1,=1+1\n2,@x\n'), { keys: ['id'], keepRule: 'first' });
    for (const [kind, text] of [['repeated', 'id,=note\n1,=1+1\n1,=1+1\n'], ['deduplicated', 'id,=note\n1,=1+1\n2,@x\n']] as const) {
      const out = await exportDuplicateResult(engine, report, kind, 'csv');
      if (!out.ok) throw new Error('export failed');
      expect(new TextDecoder().decode(out.file.bytes), kind).toBe(text);
    }
    await releaseTable(engine, report.table);
  });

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

  it('handles source columns colliding with internal SQL aliases (__rn, __cnt, __n, uppercase) across all 4 export formats and both NULL modes', async () => {
    const enc = new TextEncoder();

    // Case 1: id,__rn (keep first) across equal and distinct NULL modes and all 4 export formats
    const rnCsv = 'id,__rn\na,2\na,1\nb,3\n';
    for (const nulls of ['equal', 'distinct'] as const) {
      const report = await runOn(`rn-${nulls}.csv`, enc.encode(rnCsv), {
        keys: ['id'],
        nulls,
        keepRule: 'first',
      });
      expect(report).toMatchObject({ totalRows: 3, duplicateGroups: 1, duplicateRows: 2, extraRows: 1, keptRows: 2 });

      const csvOut = await exportDuplicateResult(engine, report, 'deduplicated', 'csv');
      expect(csvOut.ok).toBe(true);
      if (csvOut.ok) {
        expect(new TextDecoder().decode(csvOut.file.bytes).trim().split(/\r?\n/)).toEqual(['id,__rn', 'a,2', 'b,3']);
      }

      const jsonOut = await exportDuplicateResult(engine, report, 'deduplicated', 'json');
      expect(jsonOut.ok).toBe(true);
      if (jsonOut.ok) {
        expect(JSON.parse(new TextDecoder().decode(jsonOut.file.bytes))).toEqual([
          { id: 'a', __rn: 2 },
          { id: 'b', __rn: 3 },
        ]);
      }

      const ndjsonOut = await exportDuplicateResult(engine, report, 'deduplicated', 'ndjson');
      expect(ndjsonOut.ok).toBe(true);
      if (ndjsonOut.ok) {
        const rows = new TextDecoder()
          .decode(ndjsonOut.file.bytes)
          .trim()
          .split(/\r?\n/)
          .map((l) => JSON.parse(l));
        expect(rows).toEqual([
          { id: 'a', __rn: 2 },
          { id: 'b', __rn: 3 },
        ]);
      }

      const pqOut = await exportDuplicateResult(engine, report, 'deduplicated', 'parquet');
      expect(pqOut.ok).toBe(true);
      await releaseTable(engine, report.table);

      if (pqOut.ok) {
        // Re-import the exported Parquet file to confirm exact surviving rows and column names.
        const rePrep = await prepareFile({ name: 'dedup.parquet', bytes: pqOut.file.bytes });
        expect(rePrep.ok).toBe(true);
        if (rePrep.ok) {
          const reImp = await importSource(engine, { name: 'dedup.parquet', bytes: pqOut.file.bytes }, rePrep.prepared);
          expect(reImp.ok).toBe(true);
          if (reImp.ok) {
            const q = await engine.query(`SELECT id, "__rn" FROM "__dok_rows_dup_source" ORDER BY "${reImp.table.ordinal}"`);
            expect(q.rows.map((r) => ({ id: r.id, __rn: Number(r.__rn) }))).toEqual([
              { id: 'a', __rn: 2 },
              { id: 'b', __rn: 3 },
            ]);
            await releaseTable(engine, reImp.table);
          }
        }
      }
    }

    // Case 2: id,__cnt repeated rows export (and uppercase __CNT)
    const cntCsv = 'id,__cnt\na,1\na,1\nb,2\n';
    const cntReport = await runOn('cnt.csv', enc.encode(cntCsv), { keys: ['id'], keepRule: 'first' });
    const repCsv = await exportDuplicateResult(engine, cntReport, 'repeated', 'csv');
    expect(repCsv.ok).toBe(true);
    if (repCsv.ok) {
      expect(new TextDecoder().decode(repCsv.file.bytes).trim().split(/\r?\n/)).toEqual(['id,__cnt', 'a,1', 'a,1']);
    }
    await releaseTable(engine, cntReport.table);

    // Case 3: grouping on column named __n (values 10, 10, 20) must report keptRows=2, not -6
    const nCsv = '__n,__N_other\n10,x\n10,y\n20,z\n';
    const nReport = await runOn('n.csv', enc.encode(nCsv), { keys: ['__n'], keepRule: 'first' });
    expect(nReport).toMatchObject({ totalRows: 3, duplicateGroups: 1, duplicateRows: 2, extraRows: 1, keptRows: 2 });
    await releaseTable(engine, nReport.table);
  });

  it('surfaces JSON precision loss on key columns and blocks deduplicated export to prevent silent data loss', async () => {
    const json = '[{"id":9007199254740992},{"id":9007199254740993},{"id":1.5}]';
    const report = await runOn('rounded.json', new TextEncoder().encode(json), { keys: ['id'] });
    expect(report.table.diagnostics.some((d) => d.code === 'PRECISION_LOSS')).toBe(true);
    expect(report.roundedKeyColumns).toEqual(['id']);
    expect(report.dedupBlockedReason).toBeTruthy();
    expect(report.diagnostics.some((d) => d.code === 'PRECISION_LOSS_KEY')).toBe(true);

    const blocked = await exportDuplicateResult(engine, report, 'deduplicated', 'csv');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.diagnostics[0]?.code).toBe('PRECISION_LOSS_KEY');
    }
    await releaseTable(engine, report.table);

    // Literal top-level fields `id.score` and `id[score]` must NOT falsely block scalar key `id`,
    // while selecting those rounded fields directly (or a nested struct key) stays blocked.
    for (const field of ['id.score', 'id[score]']) {
      const rawJson = `[{"id":"a","${field}":1.00000000000000001},{"id":"a","${field}":2.5}]`;
      const byTextId = await runOn(`sibling-${field}.json`, new TextEncoder().encode(rawJson), { keys: ['id'] });
      expect(byTextId.table.diagnostics.some((d) => d.code === 'PRECISION_LOSS')).toBe(true);
      expect(byTextId.roundedKeyColumns).toEqual([]);
      expect(byTextId.dedupBlockedReason).toBeNull();
      const allowed = await exportDuplicateResult(engine, byTextId, 'deduplicated', 'csv');
      expect(allowed.ok).toBe(true);

      const byRoundedField = await analyzeDuplicates(engine, byTextId.table, { ...DEFAULT_OPTIONS, keys: [field] });
      expect(byRoundedField.ok).toBe(true);
      if (byRoundedField.ok) {
        expect(byRoundedField.report.roundedKeyColumns).toEqual([field]);
        expect(byRoundedField.report.dedupBlockedReason).toBeTruthy();
        const denied = await exportDuplicateResult(engine, byRoundedField.report, 'deduplicated', 'csv');
        expect(denied.ok).toBe(false);
      }
      await releaseTable(engine, byTextId.table);
    }

    // Genuine nested struct column containing a rounded field still blocks when that struct column is the key,
    // even when a literal sibling column with the same dotted name ("id.score") coexists in the file.
    const nestedJson = '[{"id":{"score":1.00000000000000001}},{"id":{"score":1.00000000000000001}}]';
    const nestedReport = await runOn('nested-rounded.json', new TextEncoder().encode(nestedJson), { keys: ['id'] });
    expect(nestedReport.roundedKeyColumns).toEqual(['id']);
    expect(nestedReport.dedupBlockedReason).toBeTruthy();
    await releaseTable(engine, nestedReport.table);

    const coexistingJson =
      '[{"id":{"score":9007199254740992},"id.score":"text"},{"id":{"score":9007199254740993},"id.score":"text"},{"id":{"score":1.5},"id.score":"text"}]';
    const coexistingReport = await runOn('coexisting-rounded.json', new TextEncoder().encode(coexistingJson), {
      keys: ['id'],
    });
    expect(coexistingReport.roundedKeyColumns).toEqual(['id']);
    expect(coexistingReport.dedupBlockedReason).toBeTruthy();
    const coexistingBlocked = await exportDuplicateResult(engine, coexistingReport, 'deduplicated', 'csv');
    expect(coexistingBlocked.ok).toBe(false);
    if (!coexistingBlocked.ok) {
      expect(coexistingBlocked.diagnostics[0]?.code).toBe('PRECISION_LOSS_KEY');
    }
    await releaseTable(engine, coexistingReport.table);
  });

  it('groups composite near-matches by typed tuples without delimiter conflation and preserves NULL', async () => {
    const enc = new TextEncoder();
    // ("A | b", "c") vs ("a", "b | c") must NOT collide into a false near-match group.
    const delimCsv = 'a,b\n"A | b",c\na,"b | c"\n';
    const delimReport = await runOn('delim.csv', enc.encode(delimCsv), { keys: ['a', 'b'] });
    expect(delimReport.nearMatchGroups).toBe(0);
    await releaseTable(engine, delimReport.table);

    // ("a", NULL) vs ("a", "<NULL>") must NOT collide, while ("Alice", NULL) vs ("alice", NULL) DOES near-match.
    const nullCsv = 'a,b\na,\na,<NULL>\nAlice,\nalice,\n';
    const nullReport = await runOn('null-tuple.csv', enc.encode(nullCsv), { keys: ['a', 'b'], nulls: 'equal' });
    expect(nullReport.nearMatchGroups).toBe(1);
    expect(nullReport.nearMatchExamples[0]?.normalized).toBe('alice | NULL');
    await releaseTable(engine, nullReport.table);
  });

  it('uses consistent 1-based record numbers across JSON and CSV', async () => {
    const json = '[{"id":1,"name":"a"},{"id":1,"name":"a"}]';
    const report = await runOn('dups.json', new TextEncoder().encode(json), { keys: ['id'] });
    expect(report.groups[0]?.rows.map((r) => r.rowNumber)).toEqual([1, 2]);
    await releaseTable(engine, report.table);
  });

  it('rebuilds the input table for analysis and downloads after an engine restart drops relations', async () => {
    const csv = 'id,status,amount\n1,open,10\n1,paid,20\n2,paid,30\n';
    const input = { name: 'retry.csv', bytes: new TextEncoder().encode(csv) };
    const prep = await prepareFile(input);
    expect(prep.ok).toBe(true);
    if (!prep.ok) return;
    const imp = await importSource(engine, input, prep.prepared);
    expect(imp.ok).toBe(true);
    if (!imp.ok) return;

    const opts: DuplicateOptions = { ...DEFAULT_OPTIONS, keys: ['id'], keepRule: 'max', orderColumn: 'amount' };

    // Simulate a worker restart after cancel: :memory: relations are gone, registered file stays.
    await engine.query('DROP VIEW IF EXISTS "dup_source"');
    await engine.query('DROP TABLE IF EXISTS "__dok_rows_dup_source"');

    const rerun = await analyzeDuplicates(engine, imp.table, opts);
    expect(rerun.ok).toBe(true);
    if (!rerun.ok) return;
    expect(rerun.report).toMatchObject({ totalRows: 3, duplicateGroups: 1, extraRows: 1, keptRows: 2 });

    // Simulate another restart right before downloading without re-running analysis.
    await engine.query('DROP VIEW IF EXISTS "dup_source"');
    await engine.query('DROP TABLE IF EXISTS "__dok_rows_dup_source"');

    const dedup = await exportDuplicateResult(engine, rerun.report, 'deduplicated', 'csv');
    expect(dedup.ok).toBe(true);
    if (dedup.ok) {
      expect(new TextDecoder().decode(dedup.file.bytes).trim().split(/\r?\n/)).toEqual([
        'id,status,amount',
        '1,paid,20',
        '2,paid,30',
      ]);
    }

    await engine.query('DROP VIEW IF EXISTS "dup_source"');
    await engine.query('DROP TABLE IF EXISTS "__dok_rows_dup_source"');

    const repeated = await exportDuplicateResult(engine, rerun.report, 'repeated', 'csv');
    expect(repeated.ok).toBe(true);
    if (repeated.ok) {
      expect(new TextDecoder().decode(repeated.file.bytes).trim().split(/\r?\n/)).toEqual([
        'id,status,amount',
        '1,open,10',
        '1,paid,20',
      ]);
    }

    await releaseTable(engine, imp.table);
  });

  it('preserves columns named __proto__, constructor and toString in group keys, rows and downloads', async () => {
    const csv = [
      '__proto__,constructor,toString,amount',
      'proto-dup,ctor-dup,val-a,10',
      'proto-dup,ctor-dup,val-b,25',
      'proto-uniq,ctor-uniq,val-c,5',
    ].join('\n');
    const report = await runOn('proto-cols.csv', new TextEncoder().encode(csv), {
      keys: ['__proto__', 'constructor'],
      keepRule: 'max',
      orderColumn: 'amount',
    });

    expect(report).toMatchObject({ totalRows: 3, duplicateGroups: 1, duplicateRows: 2, keptRows: 2 });
    const grp = report.groups[0]!;
    expect(Object.hasOwn(grp.keyValues, '__proto__')).toBe(true);
    expect(Object.hasOwn(grp.keyValues, 'constructor')).toBe(true);
    expect(grp.keyValues['__proto__']).toBe('proto-dup');
    expect(grp.keyValues['constructor']).toBe('ctor-dup');
    expect(grp.differingColumns).toEqual(['toString', 'amount']);

    expect(grp.rows).toHaveLength(2);
    for (const [idx, expectedToString] of ['val-a', 'val-b'].entries()) {
      const row = grp.rows[idx]!;
      expect(Object.hasOwn(row.values, '__proto__')).toBe(true);
      expect(Object.hasOwn(row.values, 'constructor')).toBe(true);
      expect(Object.hasOwn(row.values, 'toString')).toBe(true);
      expect(row.values['__proto__']).toBe('proto-dup');
      expect(row.values['constructor']).toBe('ctor-dup');
      expect(row.values['toString']).toBe(expectedToString);
    }

    const dedup = await exportDuplicateResult(engine, report, 'deduplicated', 'csv');
    expect(dedup.ok).toBe(true);
    if (dedup.ok) {
      expect(new TextDecoder().decode(dedup.file.bytes).trim().split(/\r?\n/)).toEqual([
        '__proto__,constructor,toString,amount',
        'proto-dup,ctor-dup,val-b,25',
        'proto-uniq,ctor-uniq,val-c,5',
      ]);
    }

    await releaseTable(engine, report.table);
  });

  it('names engine query failures as ENGINE_ERROR rather than INVALID_FORMAT', () => {
    expect(
      duplicateEngineDiagnostic(
        Object.assign(new Error('Catalog Error: Table does not exist'), { code: 'QUERY_FAILED' }),
        'Checking for duplicates',
      ),
    ).toMatchObject({ level: 'error', code: 'ENGINE_ERROR' });

    expect(
      duplicateEngineDiagnostic(
        Object.assign(new Error('Worker crashed'), { code: 'ENGINE_FAILED' }),
        'Checking for duplicates',
      ),
    ).toMatchObject({ level: 'error', code: 'ENGINE_ERROR' });

    expect(
      duplicateEngineDiagnostic(
        Object.assign(new Error('Query stopped'), { code: 'TIMEOUT' }),
        'Checking for duplicates',
      ),
    ).toMatchObject({ level: 'error', code: 'TIME_LIMIT' });

    expect(
      duplicateEngineDiagnostic(
        Object.assign(new Error('Aborted'), { name: 'AbortError' }),
        'Checking for duplicates',
      ),
    ).toMatchObject({ level: 'error', code: 'CANCELLED' });
  });
});
