/** keys.ts (#11) on its own: the key logic DAT-07 and DAT-18 share, used without a DiffPlan. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { importFile, releaseTable, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import * as logic from './logic.ts';
import { compareSchemas, findDuplicateKeys, joinCondition, keyExpr, keyMatch, keyText, nullKeyRows, pairColumns, suggestKeys, type KeyPlan, type NullMode } from './keys.ts';
import { scalar, parseDuckType } from '@dataopskit/tool-dat-03/types';

const enc = new TextEncoder();
let engine: NodeDuckDBEngine;
const open: ImportedTable[] = [];

beforeAll(async () => {
  engine = new NodeDuckDBEngine();
  await engine.ready();
}, 60_000);

afterEach(async () => {
  while (open.length > 0) await releaseTable(engine, open.pop()!);
});

afterAll(async () => {
  await engine.close();
});

async function pair(left: string, right: string, keys: string[], nulls: NullMode): Promise<KeyPlan> {
  const l = await importFile(engine, { name: 'l.csv', bytes: enc.encode(left) }, { relation: 'left' });
  const r = await importFile(engine, { name: 'r.csv', bytes: enc.encode(right) }, { relation: 'right' });
  if (!l.ok || !r.ok) throw new Error('import failed');
  open.push(l.table, r.table);
  const schema = compareSchemas(l.table, r.table);
  const byName = new Map(schema.common.map((c) => [c.name, c]));
  return { left: l.table, right: r.table, keys: keys.map((k) => byName.get(k)!), nulls };
}

describe('shared key logic (#11)', () => {
  it('is the same code DAT-07 re-exports', () => {
    expect(logic.compareSchemas).toBe(compareSchemas);
    expect(logic.findDuplicateKeys).toBe(findDuplicateKeys);
    expect(logic.suggestKeys).toBe(suggestKeys);
  });

  it('finds repeated and NULL keys from a plain KeyPlan', async () => {
    const plan = await pair('id,v\n1,a\n1,b\n2,c\n,d\n,e\n', 'ID,v\n1,x\n3,y\n', ['id'], 'equal');
    // Matched across files in case only, with the left name shown.
    expect(plan.keys[0]).toMatchObject({ name: 'id', rightName: 'ID' });
    const left = await findDuplicateKeys(engine, plan, 'left');
    expect(left).toMatchObject({ side: 'left', groups: 2, rows: 4 });
    expect(left.examples.map((e) => `${keyText(e.key)} ×${e.count}`)).toEqual(['"1" ×2', 'NULL ×2']);
    expect(await findDuplicateKeys(engine, plan, 'right')).toMatchObject({ groups: 0, rows: 0, examples: [] });
    expect(await nullKeyRows(engine, plan, 'left')).toBe(2);
    // Under NULL distinct, NULL keys never match, so they can't repeat.
    const distinct = await findDuplicateKeys(engine, { ...plan, nulls: 'distinct' }, 'left');
    expect(distinct).toMatchObject({ groups: 1, rows: 2 });
  });

  it('builds a join condition per NULL rule, casting keys whose types differ', async () => {
    const plan = await pair('id,v\n1,a\n', 'id,v\n01,a\n', ['id'], 'equal');
    expect(joinCondition(plan.keys, 'equal')).toContain('IS NOT DISTINCT FROM');
    expect(joinCondition(plan.keys, 'distinct')).not.toContain('IS NOT DISTINCT FROM');
  });

  it('pairs columns with different names, keeping keyExpr unchanged (#11)', () => {
    const pair = pairColumns({ name: 'customer_id', type: scalar('BIGINT') }, { name: 'id', type: scalar('INTEGER') });
    expect(pair).toMatchObject({ name: 'customer_id', rightName: 'id', comparison: 'exact' });
    expect(keyMatch(pair)).toBe('integer');
    expect(keyExpr(pair, 'r')).toBe('TRY_CAST(r."id" AS HUGEINT)');
    const decimal = pairColumns({ name: 'id', type: scalar('BIGINT') }, { name: 'id', type: parseDuckType('DECIMAL(3,2)') });
    expect(decimal.rightName).toBeUndefined();
    expect(keyMatch(decimal)).toBe('text');
    expect(keyExpr(decimal, 'l')).toBe('CAST(l."id" AS VARCHAR)');
    expect(joinCondition([pair], 'equal')).toBe('TRY_CAST(l."customer_id" AS HUGEINT) IS NOT DISTINCT FROM TRY_CAST(r."id" AS HUGEINT)');
  });
});
