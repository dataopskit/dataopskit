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
  } finally {
    await engine.close();
  }
});
