/**
 * Homepage search extras (#24): the product boundary with SQL Crack, and the task links under the
 * hero search. Pure functions, no DOM, so Vitest covers them.
 */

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

function normalize(query: string): string {
  return query.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** True when the query asks to visualize SQL, so the homepage offers SQL Crack. */
export function wantsSqlVisualization(query: string): boolean {
  const q = normalize(query);
  if (q.length < 3) return false;
  if (SQL_CRACK_PHRASES.some((phrase) => q.includes(phrase))) return true;
  return SQL_WORD.test(q) && VISUAL_WORD.test(q);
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
