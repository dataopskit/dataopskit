import type { Diagnostic, ToolResult } from '@dataopskit/core';
import { buildSqlList, nulWarning, quoteSqlString, type SqlListDialect, type SqlValueType } from '@dataopskit/sql-list';
import { parseTable, type Source } from './parse.ts';

export const formats = ['csv', 'markdown', 'insert', 'in', 'values'] as const;
export type Input = { text: string; table: string };
export type Options = {
  source: Source;
  header: boolean;
  format: (typeof formats)[number];
  column: number;
  dialect: SqlListDialect;
  valueType: SqlValueType;
  deduplicate: boolean;
};
export type Output = {
  columns: string[];
  preview: string[][];
  rowCount: number;
  detected: string;
  text: string;
  query: string;
  stats: string;
};

function csv(v: string) {
  return /[",\r\n]|^\s|\s$/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}
function md(v: string) {
  return v
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/\n/g, '<br>');
}
function identifier(name: string, dialect: SqlListDialect) {
  if (dialect === 'bigquery') return '\x60' + name.replace(/\\/g, '\\\\').replace(/\x60/g, '\\\x60') + '\x60';
  if (dialect === 'databricks') return '\x60' + name.replace(/\x60/g, '\x60\x60') + '\x60';
  return '"' + name.replace(/"/g, '""') + '"';
}
function tuples(rows: string[][], dialect: SqlListDialect) {
  return rows.map((row) => '(' + row.map((v) => quoteSqlString(dialect, v)).join(', ') + ')').join(',\n');
}
export function run(input: Input, o: Options): ToolResult<Output> {
  try {
    const { columns, rows, detected } = parseTable(input.text, o.source, o.header);
    const diagnostics: Diagnostic[] = [];
    const validNames =
      columns.every((c) => c.trim() && !/[\r\n]/.test(c)) &&
      new Set(columns.map((c) => c.toLowerCase())).size === columns.length;
    let text = '',
      stats = '';
    if (o.format === 'csv') {
      text = [columns, ...rows].map((row) => row.map(csv).join(',')).join('\r\n');
      if ([columns, ...rows].some((row) => row.some((c) => /^\s*[=+@-]/.test(c))))
        diagnostics.push({
          level: 'warning',
          code: 'FORMULA_TEXT',
          message: 'Some cells may be interpreted as formulas. Import as text in spreadsheet software.',
        });
    } else if (o.format === 'markdown') {
      text = [columns, columns.map(() => '---'), ...rows]
        .map((row) => '| ' + row.map(md).join(' | ') + ' |')
        .join('\n');
    } else if (o.format === 'insert') {
      if (!validNames) throw Error('INSERT requires unique, nonempty single-line headers.');
      if (!/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*){0,2}$/.test(input.table) || input.table.length > 256)
        throw Error('Use a simple table name, optionally qualified by a schema.');
      const target = input.table
        .split('.')
        .map((v) => identifier(v, o.dialect))
        .join('.');
      text =
        'INSERT INTO ' +
        target +
        ' (' +
        columns.map((v) => identifier(v, o.dialect)).join(', ') +
        ')\nVALUES\n' +
        tuples(rows, o.dialect) +
        ';';
      const nul = nulWarning(rows.flat());
      if (nul) diagnostics.push(nul);
    } else {
      if (columns[o.column] === undefined) throw Error('Choose an existing column.');
      const values = rows.map((r) => r[o.column]!);
      const list = buildSqlList(values, {
        format: o.format,
        dialect: o.dialect,
        valueType: o.valueType,
        deduplicate: o.deduplicate,
        skipNullLiterals: true,
      });
      const used = values.filter((v) => v.trim() && !/^null$/i.test(v.trim()));
      stats =
        columns[o.column] +
        ' · ' +
        list.resolvedType +
        ' · ' +
        list.itemCount +
        ' emitted · ' +
        list.skippedBlanks +
        ' blank and ' +
        list.skippedNulls +
        ' NULL skipped · ' +
        (used.length - new Set(used).size) +
        ' duplicates (' +
        list.removedDuplicates +
        ' removed)';
      diagnostics.push(...list.diagnostics);
      text = list.sql;
    }
    const query =
      validNames && input.text.length < 16000
        ? 'SELECT * FROM (VALUES\n' +
          tuples(rows, 'duckdb') +
          '\n) AS pasted(' +
          columns.map((v) => identifier(v, 'duckdb')).join(', ') +
          ');'
        : '';
    return {
      ok: true,
      output: { columns, preview: rows.slice(0, 12), rowCount: rows.length, detected, text, query, stats },
      diagnostics,
    };
  } catch (e) {
    return {
      ok: false,
      diagnostics: [
        {
          code: 'INVALID_TABLE',
          level: 'error',
          message: e instanceof Error ? e.message : 'Check the table format.',
        },
      ],
    };
  }
}
