import { describe, expect, it } from 'vitest';
import { HOME_TASKS, SQL_CRACK_URL, wantsSqlVisualization } from './home-search.ts';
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
    expect(matchIds('compare two files')).toEqual(['DAT-07']);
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
});
