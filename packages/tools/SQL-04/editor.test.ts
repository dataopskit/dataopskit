/** SQL Studio's editor: what it colors and suggests, through CodeMirror's own parser. */
import { CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { redo, undo } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { highlightTree } from '@lezer/highlight';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import type { Column } from '@dataopskit/tool-dat-03/logic';
import { describe, expect, it } from 'vitest';
import { editHistory, highlighter, replaceQuery, replacesQuery, sqlLanguage, type SchemaTable } from './editor.ts';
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

/** An editor's state with its undo history, driven the way the page and the keyboard drive it. */
class Session {
  state = EditorState.create({ doc: 'SELECT * FROM "input" LIMIT 100', extensions: [editHistory()] });
  apply(...specs: TransactionSpec[]) {
    for (const spec of specs) this.state = this.state.update(spec).state;
    return this;
  }
  /** Types at the end, one key per transaction, as the editor records typing. */
  type(text: string) {
    for (const char of text) this.apply({ changes: { from: this.state.doc.length, insert: char }, userEvent: 'input.type' });
    return this;
  }
  /** Ctrl/⌘ + A, then one edit: what enterSql does in the browser tests. */
  replace(text: string) {
    return this.apply({ changes: { from: 0, to: this.state.doc.length, insert: text }, userEvent: 'input.paste' });
  }
  put(text: string, fresh = false) {
    return this.apply(...replaceQuery(this.state, text, fresh));
  }
  undo() {
    undo({ state: this.state, dispatch: (tr) => { this.state = tr.state; } });
    return this.text;
  }
  redo() {
    redo({ state: this.state, dispatch: (tr) => { this.state = tr.state; } });
    return this.text;
  }
  get text() { return this.state.doc.toString(); }
}

describe('SQL-04 undo after the page changes the query', () => {
  it('undoes a pick from History as one step, back to the draft exactly, and redoes it', () => {
    const editor = new Session().replace('SELECT 1 AS first').replace('SELECT 2 AS second').replace('SELECT 3 AS my_draft');
    editor.put('SELECT 1 AS first');
    expect(editor.text).toBe('SELECT 1 AS first');
    expect(editor.undo()).toBe('SELECT 3 AS my_draft');
    expect(editor.redo()).toBe('SELECT 1 AS first');
    expect([editor.undo(), editor.undo(), editor.undo(), editor.undo()]).toEqual([
      'SELECT 3 AS my_draft', 'SELECT 2 AS second', 'SELECT 1 AS first', 'SELECT * FROM "input" LIMIT 100',
    ]);
  });

  it('keeps typing straight after an outside change as its own step', () => {
    const editor = new Session().type(' OFFSET 1').put('SELECT 2').type(' LIMIT 1');
    expect(editor.text).toBe('SELECT 2 LIMIT 1');
    expect(editor.undo()).toBe('SELECT 2');
    expect(editor.undo()).toBe('SELECT * FROM "input" LIMIT 100 OFFSET 1');
  });

  it('adds no step when the text is already there', () => {
    const editor = new Session().replace('SELECT 1').put('SELECT 1');
    expect(editor.undo()).toBe('SELECT * FROM "input" LIMIT 100');
  });

  it("starts a clean history with a new page's own query", () => {
    const editor = new Session().replace('SELECT 1').put('SELECT 42', true);
    expect(editor.text).toBe('SELECT 42');
    expect(editor.undo()).toBe('SELECT 42');
    expect(editor.type(' AS answer').undo()).toBe('SELECT 42');
    expect(editor.redo()).toBe('SELECT 42 AS answer');
    // Even when the text was already there, the history before it goes.
    expect(new Session().replace('SELECT 1').put('SELECT 1', true).undo()).toBe('SELECT 1');
  });

  it('never shows text nobody wrote, whatever mix of edits, outside changes, undo and redo', () => {
    // A fixed pseudo-random walk: every text undo or redo reaches is one the editor showed before.
    let seed = 7;
    const next = (n: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 16) % n;
    };
    const editor = new Session();
    const shown = new Set([editor.text]);
    for (let step = 0; step < 2_000; step++) {
      const pick = next(6);
      if (pick === 0) editor.type(`x${step % 10}`);
      else if (pick === 1) editor.replace(`SELECT ${step}`);
      else if (pick === 2) editor.put(`SELECT ${step} AS picked`, next(8) === 0);
      else if (pick === 3) editor.put([...shown][next(shown.size)]!);
      else if (pick === 4) editor.undo();
      else editor.redo();
      if (pick >= 4) expect(shown.has(editor.text), `step ${step}: ${editor.text}`).toBe(true);
      shown.add(editor.text);
    }
  });
});

describe('replacesQuery', () => {
  const edit = (before: string, change: { from: number; to?: number; insert?: string }, undone = false) => {
    const changes = EditorState.create({ doc: before }).changes(change);
    return replacesQuery(before, changes, changes.apply(EditorState.create({ doc: before }).doc).toString(), undone);
  };

  it('is false for ordinary edits', () => {
    expect(edit('SELECT 1', { from: 8, insert: '2' })).toBe(false);
    expect(edit('SELECT 1', { from: 0, to: 7 })).toBe(false);
    expect(edit('', { from: 0, insert: 'SELECT 1' })).toBe(false);
  });

  it('is true when the query is emptied or another takes its place', () => {
    expect(edit('SELECT 1', { from: 0, to: 8 })).toBe(true);
    expect(edit('SELECT 1\n', { from: 0, to: 8, insert: 'SELECT 1, 2' })).toBe(true);
  });

  it('is true for an undo that fills an empty editor with an old query', () => {
    expect(edit('', { from: 0, insert: 'SELECT 1' }, true)).toBe(true);
  });
});
