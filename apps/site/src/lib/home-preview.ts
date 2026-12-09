/**
 * The homepage's static CSV → SQL → Chart preview (#24). It shows SQL Studio's real sample: the
 * DAT-03 orders.csv and the SQL-04 sample query. The result is worked out here, at build time, so
 * the homepage never loads DuckDB-WASM. Pure functions; home-preview.test.ts pins the numbers and
 * fails if SQL-04's sample query changes, since previewResult() implements that one query only.
 */

/** SQL-04's sample query (packages/tools/SQL-04/tool.ts), which previewResult() reproduces. */
export const PREVIEW_SQL =
  'SELECT region, count(*) AS orders, sum(quantity) AS units FROM "input" GROUP BY region ORDER BY orders DESC, region';

/** Records of an RFC 4180 CSV: quoted fields may hold commas, doubled quotes and line breaks. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

export interface PreviewRow {
  region: string;
  orders: number;
  units: number;
}

/**
 * `SELECT region, count(*) AS orders, sum(quantity) AS units … GROUP BY region ORDER BY orders
 * DESC, region` over the sample CSV. An empty quantity is NULL, which sum() skips.
 */
export function previewResult(csv: string): PreviewRow[] {
  const [header, ...records] = parseCsv(csv);
  if (!header) return [];
  const region = header.indexOf('region');
  const quantity = header.indexOf('quantity');
  if (region < 0 || quantity < 0) throw new Error('The sample CSV needs region and quantity columns.');
  const groups = new Map<string, PreviewRow>();
  for (const record of records) {
    const key = record[region] ?? '';
    const group = groups.get(key) ?? { region: key, orders: 0, units: 0 };
    group.orders += 1;
    const q = record[quantity] ?? '';
    if (q !== '') group.units += Number(q);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.orders - a.orders || (a.region < b.region ? -1 : a.region > b.region ? 1 : 0));
}

/** The first `count` records of the CSV, for the preview's file panel, with the columns it shows. */
export function previewRecords(csv: string, columns: readonly string[], count: number): { columns: string[]; rows: string[][] } {
  const [header, ...records] = parseCsv(csv);
  if (!header) return { columns: [], rows: [] };
  const indexes = columns.map((c) => header.indexOf(c));
  if (indexes.some((i) => i < 0)) throw new Error('The sample CSV is missing a preview column.');
  return {
    columns: [...columns],
    rows: records.slice(0, count).map((r) => indexes.map((i) => r[i] ?? '')),
  };
}
