/** SQL Studio's editor: what it colors and suggests, through CodeMirror's own parser. */
import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { EditorState } from '@codemirror/state';
import { highlightTree } from '@lezer/highlight';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import type { Column } from '@dataopskit/tool-dat-03/logic';
import { describe, expect, it } from 'vitest';
import { highlighter, sqlLanguage, type SchemaTable } from './editor.ts';
import { duckdbKeywords } from './keywords.ts';

/** Words with a color of their own, and the table every file opens as. */
const NOT_KEYWORDS: Record<string, string> = { true: 'Bool', false: 'Bool', null: 'Null', unknown: 'Null', input: 'Identifier' };

const table = (name: string, ...columns: string[]): SchemaTable => ({ name, columns: columns.map((column) => ({ name: column }) as Column) });
const TABLES = [table('input', 'id', 'region_id', 'amount'), table('regions', 'region_code', 'label')];

const open = (doc: string, tables: readonly SchemaTable[] | undefined = TABLES) =>
  EditorState.create({ doc, extensions: [sqlLanguage(tables)] });

/** Each colored piece of a query with its class, without the "dok-sql-" prefix. */
function colors(doc: string): string[] {
  const state = open(doc);
  const found: string[] = [];
  highlightTree(syntaxTree(state), highlighter, (from, to, name) => {
    found.push(`${state.sliceDoc(from, to)} ${name.replace('dok-sql-', '')}`);
  });
  return found;
}

/** What Ctrl + Space offers where "|" is. */
async function suggestions(query: string, tables?: readonly SchemaTable[]): Promise<string[]> {
  const at = query.indexOf('|');
  const state = open(query.replace('|', ''), tables);
  const labels: string[] = [];
  for (const source of state.languageDataAt<(context: CompletionContext) => CompletionResult | null | Promise<CompletionResult | null>>('autocomplete', at)) {
    labels.push(...((await source(new CompletionContext(state, at, true)))?.options ?? []).map((option) => option.label));
  }
  return labels;
}

describe('SQL-04 keywords', () => {
  it('lists every keyword of the pinned engine, once', async () => {
    const engine = new NodeDuckDBEngine();
    try {
      const { rows } = await engine.query('SELECT DISTINCT keyword_name AS word FROM duckdb_keywords() ORDER BY 1', { maxRows: 2_000 });
      expect(rows.length).toBeGreaterThan(400);
      expect([...duckdbKeywords].sort()).toEqual(rows.map((row) => String(row.word)).sort());
    } finally {
      await engine.close();
    }
  });

  it('reads every listed word as a keyword, in either case', () => {
    const wrong = duckdbKeywords.flatMap((word) => [word, word.toUpperCase()]).flatMap((word) => {
      const kind = syntaxTree(open(word)).resolveInner(0, 1).name;
      return kind === (NOT_KEYWORDS[word.toLowerCase()] ?? 'Keyword') ? [] : [`${word}: ${kind}`];
    });
    expect(wrong).toEqual([]);
  });
});

describe('SQL-04 colors', () => {
  it('colors the keywords of a query with a CTE, joins, grouping and a window', () => {
    const query = `WITH totals AS (SELECT region_id, sum(amount) AS total FROM input WHERE amount BETWEEN 1 AND 9 GROUP BY region_id)
SELECT region_name, rank() OVER (PARTITION BY region_name ORDER BY total DESC) FROM totals LEFT JOIN regions USING (region_id)
WHERE region_name IS NOT NULL AND region_name ILIKE 'n%' EXCEPT SELECT region_name, 1 FROM regions`;
    expect(colors(query)).toEqual([
      'WITH keyword', 'AS keyword', 'SELECT keyword', 'AS keyword', 'FROM keyword', 'WHERE keyword', 'BETWEEN keyword', '1 literal', 'AND keyword', '9 literal', 'GROUP keyword', 'BY keyword',
      'SELECT keyword', 'OVER keyword', 'PARTITION keyword', 'BY keyword', 'ORDER keyword', 'BY keyword', 'DESC keyword', 'FROM keyword', 'LEFT keyword', 'JOIN keyword', 'USING keyword',
      'WHERE keyword', 'IS keyword', 'NOT keyword', 'NULL literal', 'AND keyword', 'ILIKE keyword', "'n%' string", 'EXCEPT keyword', 'SELECT keyword', '1 literal', 'FROM keyword',
    ]);
  });

  it('gives true, false and null the color of a value', () => {
    expect(colors('SELECT true, FALSE, null')).toEqual(['SELECT keyword', 'true literal', 'FALSE literal', 'null literal']);
  });

  it('keeps the colors of comments, strings, quoted names and column paths that hold a keyword', () => {
    expect(colors(`SELECT "order", i.left, 'join by' /* order by */ -- not null`)).toEqual([
      'SELECT keyword', '"order" string', "'join by' string", '/* order by */ comment', '-- not null comment',
    ]);
  });
});

describe('SQL-04 suggestions', () => {
  it('offers each keyword as one word', async () => {
    const offered = await suggestions('S|');
    expect(offered.filter((label) => /\s/.test(label))).toEqual([]);
    expect(offered).toEqual(expect.arrayContaining(['ORDER', 'BY', 'JOIN', 'LEFT', 'BETWEEN', 'USING']));
  });

  it.each([
    ['the table by its alias', 'SELECT i.| FROM input i', ['id', 'region_id', 'amount']],
    ['the table by its alias, before a join', 'SELECT i.| FROM input i LEFT JOIN regions r ON true', ['id', 'region_id', 'amount']],
    ['a joined table by its alias', 'SELECT * FROM input i JOIN regions r ON r.|', ['region_code', 'label']],
    ['a joined table by its name', 'SELECT * FROM input JOIN regions ON regions.|', ['region_code', 'label']],
    ['a quoted table by its alias', 'SELECT i.| FROM "input" i ORDER BY 1', ['id', 'region_id', 'amount']],
  ])('offers the columns of %s', async (_label, query, columns) => {
    expect(await suggestions(query)).toEqual(columns);
  });

  it('does not take a keyword after the table for its alias', async () => {
    for (const word of ['order', 'join', 'left', 'using']) expect(await suggestions(`SELECT ${word}.| FROM input ${word} `), word).toEqual([]);
  });
});
