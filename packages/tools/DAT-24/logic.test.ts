import { expect, it } from 'vitest';
import { defaults, sqlFor, summarize } from './logic.ts';
import type { ImportedTable } from '@dataopskit/tool-dat-03/logic';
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
