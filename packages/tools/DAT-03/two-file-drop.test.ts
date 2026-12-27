import { describe, expect, it } from 'vitest';
import { isAcceptedTabularFile, planTwoFileDrop } from './two-file-drop.ts';

const f = (name: string, size = 10) => ({ name, size });

describe('planTwoFileDrop', () => {
  it('accepts Parquet, CSV, TSV, TXT, JSON, NDJSON, JSONL (any case) and rejects other types', () => {
    for (const name of ['a.parquet', 'b.CSV', 'c.tsv', 'd.txt', 'e.json', 'f.ndjson', 'g.jsonl']) {
      expect(isAcceptedTabularFile(name), name).toBe(true);
    }
    for (const name of ['photo.png', 'sheet.xlsx', 'doc.pdf', 'archive.zip', 'README']) {
      expect(isAcceptedTabularFile(name), name).toBe(false);
    }
  });

  it('fills the targeted side when empty and announces replacement when already filled', () => {
    expect(planTwoFileDrop([f('a.csv')], 'left', { left: '', right: '' })).toEqual({
      ok: true,
      assignments: [{ side: 'left', index: 0, replaced: '' }],
      notice: '',
    });
    expect(planTwoFileDrop([f('b.csv')], 'right', { left: 'a.csv', right: '' })).toEqual({
      ok: true,
      assignments: [{ side: 'right', index: 0, replaced: '' }],
      notice: '',
    });
    expect(planTwoFileDrop([f('new.csv')], 'left', { left: 'old.csv', right: '' })).toEqual({
      ok: true,
      assignments: [{ side: 'left', index: 0, replaced: 'old.csv' }],
      notice: 'Replaced Left (old.csv) with new.csv.',
    });
  });

  it('fills Left then Right on outer zone, and refuses to guess when both sides already have files', () => {
    expect(planTwoFileDrop([f('a.csv')], 'zone', { left: '', right: '' })).toMatchObject({
      ok: true,
      assignments: [{ side: 'left', index: 0, replaced: '' }],
    });
    expect(planTwoFileDrop([f('b.csv')], 'zone', { left: 'a.csv', right: '' })).toMatchObject({
      ok: true,
      assignments: [{ side: 'right', index: 0, replaced: '' }],
    });
    expect(planTwoFileDrop([f('c.csv')], 'zone', { left: 'a.csv', right: 'b.csv' })).toMatchObject({
      ok: false,
      code: 'BOTH_SIDES_FILLED',
    });
  });

  it('fills Left then Right when two files are dropped together, and announces any replacement', () => {
    expect(planTwoFileDrop([f('a.csv'), f('b.parquet')], 'left', { left: '', right: '' })).toEqual({
      ok: true,
      assignments: [
        { side: 'left', index: 0, replaced: '' },
        { side: 'right', index: 1, replaced: '' },
      ],
      notice: 'Loaded a.csv into Left and b.parquet into Right.',
    });
    expect(planTwoFileDrop([f('c.csv'), f('d.csv')], 'zone', { left: 'a.csv', right: 'b.csv' })).toEqual({
      ok: true,
      assignments: [
        { side: 'left', index: 0, replaced: 'a.csv' },
        { side: 'right', index: 1, replaced: 'b.csv' },
      ],
      notice: 'Replaced Left (a.csv) with c.csv and Right (b.csv) with d.csv.',
    });
  });

  it('refuses more than two files and unsupported types without replacing anything', () => {
    expect(planTwoFileDrop([f('a.csv'), f('b.csv'), f('c.csv')], 'left', { left: 'x.csv', right: '' })).toMatchObject({
      ok: false,
      code: 'TOO_MANY_FILES',
    });
    expect(planTwoFileDrop([f('a.csv'), f('notes.pdf')], 'zone', { left: 'x.csv', right: '' })).toMatchObject({
      ok: false,
      code: 'UNSUPPORTED_FILE',
    });
  });
});
