import { decodeHTML } from 'entities';
import { detectTableFormat } from '@dataopskit/core/detect-text';

export const MAX_INPUT_BYTES = 262_144;
export const sources = ['auto', 'terminal', 'markdown', 'html', 'tsv', 'lines'] as const;
export type Source = (typeof sources)[number];

// Consume whole attributes, including quoted values. Ignore data-* and ARIA
// metadata and text such as title="colspan=2".
function checkSpans(tag: string) {
  const attrs = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/g;
  for (const [, name, double, single, bare] of tag.matchAll(attrs)) {
    if (!/^(?:colspan|rowspan)$/i.test(name!)) continue;
    const span = decodeHTML(double ?? single ?? bare ?? '').trim();
    if (!/^0*1$/.test(span)) throw Error('Unmerge spanned cells before pasting.');
  }
}

// Read only row and cell boundaries. Never construct a document, load an asset or interpret attributes.
function htmlRows(text: string) {
  const rows: string[][] = [];
  let row: string[] | undefined,
    cell: string | undefined,
    tables = 0;
  function endCell() {
    if (cell !== undefined) row?.push(cell.trim());
    cell = undefined;
  }
  function endRow() {
    endCell();
    if (row?.length) rows.push(row);
    row = undefined;
  }
  const tokens = /<!--|<\/?[a-zA-Z][\w:-]*(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+|</gy;
  let token: RegExpExecArray | null;
  while ((token = tokens.exec(text))) {
    const s = token[0];
    if (s === '<!--') {
      const end = text.indexOf('-->', tokens.lastIndex);
      if (end < 0) throw Error('Close the HTML comment.');
      tokens.lastIndex = end + 3;
      continue;
    }
    const tag = /^<(\/?)([A-Za-z0-9:-]+)/.exec(s);
    if (!tag) {
      if (cell !== undefined) cell += decodeHTML(s.replace(/\s+/g, ' '));
      continue;
    }
    const close = !!tag[1],
      name = tag[2]!.toLowerCase();
    if (['script', 'style', 'template'].includes(name) && !close) {
      const end = new RegExp('</' + name + '\\s*>', 'ig');
      end.lastIndex = tokens.lastIndex;
      if (!end.exec(text)) throw Error('Unclosed script, style or template.');
      tokens.lastIndex = end.lastIndex;
      continue;
    }
    if (name === 'table') {
      if (close) endRow();
      else if (++tables > 1) throw Error('Paste one table without nested tables.');
    } else if (name === 'tr') {
      endRow();
      if (!close) row = [];
    } else if (name === 'td' || name === 'th') {
      endCell();
      if (!close) {
        checkSpans(s);
        if (!row) throw Error('HTML cells need a table row.');
        cell = '';
      }
    } else if (name === 'br' && cell !== undefined) cell += '\n';
  }
  endRow();
  return rows;
}

// Excel-style TSV quoting, including embedded newlines and doubled quotes.
function tsv(text: string) {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = '',
    quoted = false,
    closed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === '\t' || c === '\n') {
      row.push(cell);
      cell = '';
      closed = false;
      if (c === '\n') {
        rows.push(row);
        row = [];
      }
    } else if (closed) throw Error('Expected a tab or line end after a closing quote.');
    else if (c === '"' && !cell) quoted = true;
    else cell += c;
  }
  if (quoted) throw Error('Close the quoted spreadsheet cell.');
  row.push(cell);
  rows.push(row);
  return rows;
}

function markdown(line: string) {
  const row: string[] = [];
  let cell = '';
  const outer = line.trimStart().startsWith('|');
  const s = line.trim().replace(/^\|/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\' && ['|', '\\'].includes(s[i + 1] ?? '')) cell += s[++i];
    else if (c === '|') {
      row.push(cell.trim());
      cell = '';
    } else cell += c;
  }
  if (!outer || cell || !row.length) row.push(cell.trim());
  return row.map((v) => decodeHTML(v.replace(/<br\s*\/?>/gi, '\n')));
}

function terminal(lines: string[]) {
  const border = /^[+┌┬┐├┼┤└┴┘╔╗╚╝╠╣╬╦╩╭╮╰╯┏┓┗┛┣┫┳┻╋─━═=-]+$/;
  const first = lines.findIndex((l) => border.test(l.trim()));
  const boxed = first >= 0 && first === lines.findIndex((line) => line.trim().length > 0);
  const single = !boxed && first >= 0 && /^-+$/.test(lines[first]!.trim());
  const rows: string[][] = [];
  let wrapped: boolean[] = [];
  for (const [index, line] of lines.entries()) {
    const s = line.trim();
    if (
      (!s && !(single && index > first && line.length)) ||
      (single ? index === first : border.test(s)) ||
      /^\(\d+ rows?\)$|^\d+ row(?:s|\(s\))? (?:selected|returned|in set|produced)\b|^Time: \d/i.test(s)
    )
      continue;
    const inside = boxed ? s.replace(/^[|│┃║]/, '').replace(/[|│┃║]$/, '') : line;
    const raw = inside.split(/[|│┃║]/);
    const cells = raw.map((c) => c.trim());
    // Only consume a flush marker when the following physical row actually
    // continues the same fields. A literal grade or language can end in '+'.
    const next = raw.map((c) => !boxed && index > first && c.endsWith('+'));
    if (next.some(Boolean)) {
      const following = lines[index + 1]?.split(/[|│┃║]/);
      if (
        !following ||
        following.length !== cells.length ||
        next.every(Boolean) ||
        following.some((v, i) => !next[i] && v.trim() !== '')
      )
        next.fill(false);
    }
    const values = cells.map((c, i) => (next[i] ? c.slice(0, -1).trimEnd() : c));
    if (wrapped.some(Boolean)) {
      const prev = rows.at(-1)!;
      if (prev.length !== values.length || values.some((c, i) => !wrapped[i] && c))
        throw Error('Ambiguous wrapped row. Paste as tab-separated cells.');
      values.forEach((v, i) => {
        if (wrapped[i]) prev[i] += '\n' + v;
      });
    } else rows.push(values);
    wrapped = next;
  }
  return rows;
}

function rectangularTsv(text: string): string[][] | null {
  if (!text.includes('\t')) return null;
  try {
    const rows = tsv(text);
    const width = rows[0]?.length ?? 0;
    if (width < 2) return null;
    return rows.every((r) => r.length === width) ? rows : null;
  } catch {
    return null;
  }
}

export function parseTable(raw: string, source: Source, header: boolean) {
  if (raw.length > MAX_INPUT_BYTES) throw Error('Paste up to 256 KiB at once.');
  if (!raw.trim()) throw Error('Paste a table or column first.');
  if (new TextEncoder().encode(raw).length > MAX_INPUT_BYTES) throw Error('Paste up to 256 KiB at once.');
  const text = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n$/, '');
  if (text.includes('\0')) throw Error('Remove NUL characters before converting.');
  let detected = source === 'auto' ? (detectTableFormat(text) ?? 'lines') : source;
  const lines = text.split('\n');
  let matrix: string[][];
  if (source === 'auto' && detected === 'lines') {
    // Inside DAT-20, Auto keeps columns that explicit TSV keeps: single tab-separated rows,
    // rows starting with an empty cell, and quoted multiline cells in row 1.
    const fallback = rectangularTsv(text);
    if (fallback) {
      detected = 'tsv';
      matrix = fallback;
    } else {
      matrix = lines.map((l) => [l]);
    }
  } else if (detected === 'html') matrix = htmlRows(text);
  else if (detected === 'tsv') matrix = tsv(text);
  else if (detected === 'terminal') matrix = terminal(lines);
  else if (detected === 'markdown') {
    const rows = lines.filter((s) => s.trim()).map(markdown);
    if (!rows[1]?.every((s) => /^:?-+:?$/.test(s)) || rows[0]?.length !== rows[1].length)
      throw Error('Use a Markdown header followed by a matching divider row.');
    rows.splice(1, 1);
    matrix = rows;
  } else matrix = lines.map((l) => [l]);
  const width = matrix[0]?.length ?? 0;
  if (!width || width > 100 || matrix.length > 25001) throw Error('Use 1–100 columns and up to 25,000 data rows.');
  const bad = matrix.findIndex((r) => r.length !== width);
  if (bad >= 0)
    throw Error('Row ' + (bad + 1) + ' has ' + matrix[bad]!.length + ' cells. Expected ' + width + '.');
  const columns = header ? matrix.shift()! : Array.from({ length: width }, (_, i) => 'column_' + (i + 1));
  if (!matrix.length || matrix.length > 25000)
    throw Error('Use 1–25,000 data rows. For one value, turn off the header option.');
  return { columns, rows: matrix, detected };
}
