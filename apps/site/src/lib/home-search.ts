/**
 * Homepage search extras (#24, #33): the product boundary with SQL Crack, the catalog's result line
 * when a suggestion shows, and the task links under the hero search. The header search uses the
 * SQL Crack boundary and result line too (#58). Pure functions, no DOM, so Vitest covers them.
 */
import { MAX_SEARCH_QUERY_CHARS, resultLabel } from './tool-filter.ts';

/** SQL Crack's home page. A plain, fixed link: it never carries the query or any other input. */
export const SQL_CRACK_URL = 'https://sqlcrack.com/';

/**
 * Words that mean "draw my SQL as a diagram", which is SQL Crack's job, not DataOpsKit's. A query
 * shows the SQL Crack link when it contains one of these phrases, or a word starting with
 * "visuali" / "diagram" / "lineage" / "flow" next to "sql" or "query".
 */
const SQL_CRACK_PHRASES = [
  'sql crack',
  'sqlcrack',
  'query flow',
  'query graph',
  'query plan diagram',
  'sql diagram',
  'sql flow',
  'sql graph',
  'sql lineage',
  'sql visual',
  'visual sql',
  'visualize sql',
  'visualise sql',
  'visualize query',
  'visualise query',
  'diagram sql',
  'query diagram',
] as const;

const SQL_WORD = /\b(sql|query|queries|select|join|joins|cte|ctes)\b/;
const VISUAL_WORD = /\b(visuali[sz]\w*|visual|diagrams?|flow\w*|graphs?|lineage|draw|chart the)\b/;

const SPREADSHEET_WORKBOOK_WORD = /\b(xlsx|xls|excel)\b/;

function normalize(query: string): string {
  return query.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** True when the query asks to visualize SQL, so the homepage offers SQL Crack. */
export function wantsSqlVisualization(query: string): boolean {
  const trimmed = query.trim();
  if (trimmed.length < 3 || trimmed.length > MAX_SEARCH_QUERY_CHARS) return false;
  const q = normalize(trimmed);
  if (q.length < 3) return false;
  if (SQL_CRACK_PHRASES.some((phrase) => q.includes(phrase))) return true;
  return SQL_WORD.test(q) && VISUAL_WORD.test(q);
}

/**
 * True when the query mentions Excel or .xlsx/.xls files. No tool opens .xlsx workbooks directly,
 * so search explains how to paste copied cells into Paste to Table or export CSV instead.
 */
export function wantsSpreadsheetWorkbook(query: string): boolean {
  const trimmed = query.trim();
  if (trimmed.length < 3 || trimmed.length > MAX_SEARCH_QUERY_CHARS) return false;
  return SPREADSHEET_WORKBOOK_WORD.test(normalize(trimmed));
}

/** Said where no DataOpsKit tool matches but a suggestion shows, instead of "No tools match" (#33). */
export const NO_MATCHING_TOOLS = 'No matching DataOpsKit tools';

/**
 * The catalog's result line (#33). A suggestion under the search (SQL Crack) counts as a result, so
 * a search that gets one never reads as failed: "No matching DataOpsKit tools · 1 suggestion under
 * the search", not "No tools match".
 */
export function homeResultLabel(shown: number, total: number, suggestions: number): string {
  if (suggestions <= 0) return resultLabel(shown, total);
  const extra = `${suggestions} ${suggestions === 1 ? 'suggestion' : 'suggestions'} under the search`;
  return `${shown === 0 ? NO_MATCHING_TOOLS : resultLabel(shown, total)} · ${extra}`;
}

/**
 * Short task links under the hero search: plain words a first-time visitor might type, each going
 * straight to the tool that does it. The e2e test checks every target is a live tool page.
 */
export const HOME_TASKS = [
  { label: 'Query a file with SQL', toolId: 'SQL-04' },
  { label: 'Compare two files', toolId: 'DAT-07' },
  { label: 'Explain a cron schedule', toolId: 'ORC-01' },
  { label: 'Find idle Snowflake credits', toolId: 'SNF-01' },
] as const;
