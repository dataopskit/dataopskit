import { describe, expect, it } from 'vitest';
import { SAMPLE_FILES } from '@dataopskit/tool-dat-03';
import { sql04Tool } from '@dataopskit/tool-sql-04';
import { parseCsv, PREVIEW_SQL, previewRecords, previewResult } from './home-preview.ts';

const csv = new TextDecoder().decode(SAMPLE_FILES.csv().bytes);

describe('homepage preview (#24)', () => {
  it('uses SQL Studio’s sample query, which previewResult() reproduces', () => {
    const sample = sql04Tool.sample?.input as { sql: string; file?: { name: string } } | undefined;
    expect(sample?.sql).toBe(PREVIEW_SQL);
    expect(sample?.file?.name).toBe('orders.csv');
  });

  it('shows the true result of the query on the sample file', () => {
    expect(previewResult(csv)).toEqual([
      { region: 'AMER', orders: 3, units: 4 },
      { region: 'EMEA', orders: 2, units: 3 },
      { region: 'APAC', orders: 1, units: 12 },
    ]);
  });

  it('reads quoted fields with commas, quotes and line breaks', () => {
    expect(parseCsv('a,b\n1,"x, ""y""\nz"\r\n2,\n')).toEqual([
      ['a', 'b'],
      ['1', 'x, "y"\nz'],
      ['2', ''],
    ]);
    expect(parseCsv(csv)).toHaveLength(7);
  });

  it('takes the first records for the file panel', () => {
    expect(previewRecords(csv, ['region', 'quantity'], 3)).toEqual({
      columns: ['region', 'quantity'],
      rows: [
        ['EMEA', '3'],
        ['AMER', '1'],
        ['APAC', '12'],
      ],
    });
    expect(() => previewRecords(csv, ['nope'], 1)).toThrow();
  });
});
