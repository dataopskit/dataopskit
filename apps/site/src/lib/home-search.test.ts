import { describe, expect, it } from 'vitest';
import { HOME_TASKS, homeResultLabel, SQL_CRACK_URL, wantsSpreadsheetWorkbook, wantsSqlVisualization } from './home-search.ts';
import { CATEGORY_LABELS, LIVE_TOOLS } from './registry.ts';
import { searchItem, searchTools } from './tool-filter.ts';
import { ownerLinks } from './owner.ts';

const items = LIVE_TOOLS.map((t) =>
  searchItem({ ...t, categoryLabel: CATEGORY_LABELS[t.category as keyof typeof CATEGORY_LABELS] ?? t.category }),
);
const matchIds = (query: string): string[] =>
  searchTools(items, { query, category: '', role: '' }).matches.map((i) => LIVE_TOOLS[i]!.id);

describe('homepage search tasks (#24)', () => {
  it('finds the right tool for plain task words', () => {
    expect(matchIds('query a csv')).toEqual(['SQL-04']);
    expect(matchIds('compare two files')[0]).toBe('DAT-07');
    expect(matchIds('explain a cron schedule')[0]).toBe('ORC-01');
    expect(matchIds('find idle snowflake credits')).toEqual(['SNF-01']);
    // No tool draws SQL: that query gets the SQL Crack link instead.
    expect(matchIds('visualize sql')).toEqual([]);
  });

  it('task links point at live tools', () => {
    const ids = new Set(LIVE_TOOLS.map((t) => t.id));
    for (const task of HOME_TASKS) expect(ids.has(task.toolId), task.toolId).toBe(true);
  });
});

describe('SQL Crack boundary (#24)', () => {
  it.each([
    'visualize sql',
    'Visualize SQL',
    'visualise my query',
    'query flow',
    'sql diagram',
    'sql crack',
    'SQLCrack',
    'sql lineage',
    'diagram of a sql join',
    'draw sql',
  ])('offers SQL Crack for %j', (q) => {
    expect(wantsSqlVisualization(q)).toBe(true);
  });

  it.each(['', 'sq', 'sql', 'query a csv', 'compare two files', 'cron', 'data flow', 'chart', 'sql studio', 'jwt'])(
    'does not offer SQL Crack for %j',
    (q) => {
      expect(wantsSqlVisualization(q)).toBe(false);
    },
  );

  it('links to the same fixed URL as the About page', () => {
    expect(SQL_CRACK_URL).toBe('https://sqlcrack.com/');
    expect(ownerLinks().some((l) => l.url === SQL_CRACK_URL)).toBe(true);
  });

  it('ignores oversized queries in SQL Crack and spreadsheet workbook hints', () => {
    const hugeSql = `visualize sql ${'x'.repeat(500)}`;
    const hugeXlsx = `open xlsx ${'x'.repeat(500)}`;
    expect(wantsSqlVisualization(hugeSql)).toBe(false);
    expect(wantsSpreadsheetWorkbook(hugeXlsx)).toBe(false);
  });
});

describe('spreadsheet workbook guidance (.xlsx / Excel)', () => {
  it.each(['xlsx', 'XLSX', 'open xlsx', 'excel', 'excel to sql', 'xls'])('offers Paste to Table / CSV note for %j', (q) => {
    expect(wantsSpreadsheetWorkbook(q)).toBe(true);
  });

  it.each(['', 'xl', 'csv', 'parquet', 'spreadsheet', 'sql'])('does not show the workbook note for %j', (q) => {
    expect(wantsSpreadsheetWorkbook(q)).toBe(false);
  });
});

describe('catalog result line with a suggestion (#33)', () => {
  it('reads as the usual count with no suggestion', () => {
    expect(homeResultLabel(9, 9, 0)).toBe('Showing all 9 tools');
    expect(homeResultLabel(2, 9, 0)).toBe('Showing 2 of 9 tools');
    expect(homeResultLabel(0, 9, 0)).toBe('No tools match (9 available)');
  });

  it('counts the suggestion, so a search that gets one never says "No tools match"', () => {
    expect(homeResultLabel(0, 9, 1)).toBe('No matching DataOpsKit tools · 1 suggestion under the search');
    expect(homeResultLabel(2, 9, 1)).toBe('Showing 2 of 9 tools · 1 suggestion under the search');
    expect(homeResultLabel(0, 9, 2)).toBe('No matching DataOpsKit tools · 2 suggestions under the search');
    expect(homeResultLabel(0, 9, 1)).not.toMatch(/No tools match/);
  });
});
