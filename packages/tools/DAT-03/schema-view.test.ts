import { describe, expect, it } from 'vitest';
import { buildSchemaPage, SCHEMA_PAGE_SIZE } from './schema-view.ts';
import type { Column } from './logic.ts';

function col(name: string, typeName = 'BIGINT', inferred = 'BIGINT'): Column {
  return {
    name,
    type: { kind: 'scalar', name: typeName },
    required: false,
    inferred,
    choices: ['BIGINT', 'VARCHAR'],
  };
}

describe('buildSchemaPage', () => {
  it('keeps ordinary schemas (up to SCHEMA_PAGE_SIZE) unpaged and unchanged', () => {
    const cols = Array.from({ length: SCHEMA_PAGE_SIZE }, (_, i) => col(`c_${i + 1}`));
    const view = buildSchemaPage(cols, 'c_1', 3);
    expect(view.wide).toBe(false);
    expect(view.rows).toHaveLength(SCHEMA_PAGE_SIZE);
    expect(view.page).toBe(0);
    expect(view.pageCount).toBe(1);
    expect(view.start).toBe(1);
    expect(view.end).toBe(SCHEMA_PAGE_SIZE);
  });

  it('pages wide schemas and keeps tab-stop rows bounded at 400 and 1,500 columns', () => {
    for (const total of [400, 1500]) {
      const cols = Array.from({ length: total }, (_, i) => col(`col_${i + 1}`));
      const p0 = buildSchemaPage(cols, '', 0);
      expect(p0.wide).toBe(true);
      expect(p0.rows).toHaveLength(SCHEMA_PAGE_SIZE);
      expect(p0.start).toBe(1);
      expect(p0.end).toBe(SCHEMA_PAGE_SIZE);
      expect(p0.pageCount).toBe(Math.ceil(total / SCHEMA_PAGE_SIZE));

      const last = buildSchemaPage(cols, '', 999);
      expect(last.page).toBe(last.pageCount - 1);
      expect(last.rows.at(-1)?.index).toBe(total);
      expect(last.rows.at(-1)?.column.name).toBe(`col_${total}`);
    }
  });

  it('filters columns case-insensitively and preserves original 1-based column numbers', () => {
    const cols = Array.from({ length: 400 }, (_, i) => col(i === 386 ? 'Customer_Zip' : `col_${i + 1}`));
    const view = buildSchemaPage(cols, '  customer_zip ', 0);
    expect(view.wide).toBe(true);
    expect(view.matchCount).toBe(1);
    expect(view.rows).toHaveLength(1);
    expect(view.rows[0]?.index).toBe(387);
    expect(view.rows[0]?.column.name).toBe('Customer_Zip');

    const none = buildSchemaPage(cols, 'does_not_exist', 0);
    expect(none.matchCount).toBe(0);
    expect(none.rows).toEqual([]);
    expect(none.start).toBe(0);
    expect(none.end).toBe(0);
  });

  it('keeps changed types visible even when filtered out or on another page', () => {
    const cols = Array.from({ length: 400 }, (_, i) =>
      i === 399 ? col('col_400', 'VARCHAR', 'BIGINT') : col(`col_${i + 1}`),
    );
    const page1 = buildSchemaPage(cols, '', 0);
    expect(page1.rows.some((r) => r.column.name === 'col_400')).toBe(false);
    expect(page1.changed).toHaveLength(1);
    expect(page1.changed[0]).toMatchObject({ index: 400, currentType: 'VARCHAR', changed: true });

    const filteredOut = buildSchemaPage(cols, 'col_1', 0);
    expect(filteredOut.rows.some((r) => r.column.name === 'col_400')).toBe(false);
    expect(filteredOut.changed).toHaveLength(1);
    expect(filteredOut.changed[0]?.column.name).toBe('col_400');
  });
});
