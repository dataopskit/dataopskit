import { displayType } from './types.ts';
import type { Column } from './logic.ts';

/**
 * Schemas with more than this many columns show a filter box, a skip link, and one page at a time,
 * so the number of keyboard tab stops never grows with the number of columns.
 * Files up to this size render every row directly, unchanged.
 */
export const SCHEMA_PAGE_SIZE = 25;

export interface IndexedColumn {
  /** 1-based position in the file's schema. */
  index: number;
  column: Column;
  currentType: string;
  changed: boolean;
}

export interface SchemaPage {
  /** True when the schema has more columns than SCHEMA_PAGE_SIZE and uses filter/paging controls. */
  wide: boolean;
  totalColumns: number;
  /** Every column whose type was changed by hand, regardless of filter or current page. */
  changed: IndexedColumn[];
  /** Total columns matching the current filter. */
  matchCount: number;
  /** 0-based current page, clamped to [0, pageCount - 1]. */
  page: number;
  pageCount: number;
  /** 1-based start and end offsets into the matching list (0 when matchCount === 0). */
  start: number;
  end: number;
  /** Rows to render on the current page. */
  rows: IndexedColumn[];
}

export function buildSchemaPage(
  columns: readonly Column[],
  query: string,
  requestedPage: number,
  pageSize = SCHEMA_PAGE_SIZE,
): SchemaPage {
  const indexed: IndexedColumn[] = columns.map((column, i) => {
    const currentType = displayType(column.type);
    return {
      index: i + 1,
      column,
      currentType,
      changed: column.inferred !== undefined && currentType !== column.inferred,
    };
  });
  const changed = indexed.filter((item) => item.changed);
  const wide = indexed.length > pageSize;
  if (!wide) {
    return {
      wide: false,
      totalColumns: indexed.length,
      changed,
      matchCount: indexed.length,
      page: 0,
      pageCount: 1,
      start: indexed.length > 0 ? 1 : 0,
      end: indexed.length,
      rows: indexed,
    };
  }
  const needle = query.trim().toLowerCase();
  const matched = needle ? indexed.filter((item) => item.column.name.toLowerCase().includes(needle)) : indexed;
  const pageCount = Math.max(1, Math.ceil(matched.length / pageSize));
  const page = Math.min(Math.max(0, Math.floor(requestedPage)), pageCount - 1);
  const sliceStart = page * pageSize;
  const rows = matched.slice(sliceStart, sliceStart + pageSize);
  return {
    wide: true,
    totalColumns: indexed.length,
    changed,
    matchCount: matched.length,
    page,
    pageCount,
    start: rows.length > 0 ? sliceStart + 1 : 0,
    end: sliceStart + rows.length,
    rows,
  };
}
