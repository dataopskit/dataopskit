/**
 * Tool filter for the homepage quick-jump (scripts/home.ts) and the quick-open dialog on every
 * page (scripts/quick-open-panel.ts). Pure functions with no DOM access, so they are unit tested in Vitest.
 */

export interface FilterableTool {
  id: string;
  name: string;
  summary: string;
  category: string;
  categoryLabel: string;
  roles: readonly string[];
  /** Tool status ('beta' | 'stable'), used by the status filter chips. */
  status?: string;
  /** Search synonyms from the tool definition (ToolDef.keywords). */
  keywords?: readonly string[];
}

export interface FilterState {
  query: string;
  /** Category key, or '' for all categories. */
  category: string;
  /** Role key, or '' for all roles. */
  role: string;
  /** Status ('stable' | 'beta'), or '' for any status. */
  status?: string;
}

/** Lower-cased text a query is matched against: ID, name, category, summary and keywords. */
export function searchText(tool: FilterableTool): string {
  return [tool.id, tool.name, tool.category, tool.categoryLabel, tool.summary, ...(tool.keywords ?? [])]
    .join(' ')
    .toLowerCase();
}

/** Longest query searched against the catalog; longer text is pasted content, not a tool name. */
export const MAX_SEARCH_QUERY_CHARS = 120;
/** Most query terms checked in an exact search. */
export const MAX_SEARCH_TERMS = 12;
/** Most query terms allowed before skipping fuzzy edit-distance passes. */
export const MAX_FUZZY_TERMS = 6;

export interface SearchWork {
  editDistanceCalls: number;
  termChecks: number;
}

let activeWork: SearchWork | null = null;

/** Runs `fn` while counting edit-distance and term checks, so long-query tests measure work directly. */
export function measureSearchWork<T>(fn: () => T): { value: T; work: SearchWork } {
  const work: SearchWork = { editDistanceCalls: 0, termChecks: 0 };
  const prev = activeWork;
  activeWork = work;
  try {
    return { value: fn(), work };
  } finally {
    activeWork = prev;
  }
}

function isQueryTooLong(query: string): boolean {
  return query.trim().length > MAX_SEARCH_QUERY_CHARS;
}

function normalize(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** Small words people type between the ones that matter: "parquet to csv", "create table from csv". */
const FILLER_WORDS: ReadonlySet<string> = new Set(['a', 'an', 'and', 'for', 'from', 'in', 'into', 'my', 'of', 'on', 'the', 'to', 'with']);

/** The words of a query a tool must match: filler words are left out unless the query has nothing else. */
function queryTerms(query: string): string[] {
  const all = normalize(query).split(' ').filter(Boolean);
  const terms = all.filter((term) => !FILLER_WORDS.has(term));
  return terms.length ? terms : all;
}

/**
 * Words that start a task without naming it: "find idle snowflake credits", "read jwt", "what is
 * cidr". Left out: verbs that decide whether a tool fits, such as "make" (no tool makes a JWT).
 */
const TASK_WORDS: ReadonlySet<string> = new Set(['find', 'open', 'read', 'show', 'view', 'what', 'is']);

/**
 * The query to search for: as typed when a tool matches it exactly ("open parquet"), otherwise
 * without its task words. Before #137 these matched only by chance, as a typo of some other word.
 */
function withoutTaskWords(texts: readonly string[], query: string): string {
  if (isQueryTooLong(query)) return query;
  const terms = queryTerms(query);
  if (terms.length > MAX_SEARCH_TERMS) return query;
  const rest = terms.filter((term) => !TASK_WORDS.has(term));
  if (!rest.length || rest.length === terms.length) return query;
  const typed: FilterState = { query, category: '', role: '' };
  return texts.some((text) => matchesTool(text, '', [], typed)) ? query : rest.join(' ');
}

/** Terms of these lengths must start a word: "har" is inside "varchar" and "to_char" (#207). */
const WORD_START_MIN = 2;
const WORD_START_MAX = 3;

/**
 * True when the text holds the term. A longer term may sit inside a word ("mask" finds "netmask");
 * one of two or three letters only counts at the start of one. A single letter is a query just
 * begun, so it matches anywhere.
 */
function hasTerm(text: string, term: string): boolean {
  if (activeWork) activeWork.termChecks += 1;
  if (term.length < WORD_START_MIN || term.length > WORD_START_MAX) return text.includes(term);
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + 1)) {
    if (at === 0 || !/[a-z0-9]/.test(text[at - 1]!)) return true;
  }
  return false;
}

/**
 * True when every query term (filler words aside) appears in the tool's search text (see
 * hasTerm()), and the tool matches the selected category and role chips.
 * IDs also match without the hyphen ("snf01" finds SNF-01).
 */
export function matchesTool(
  text: string,
  category: string,
  roles: readonly string[],
  state: FilterState,
  typos = false,
  status = '',
): boolean {
  if (state.category && category !== state.category) return false;
  if (state.role && !roles.includes(state.role)) return false;
  if (state.status && status !== state.status) return false;
  if (isQueryTooLong(state.query)) return false;
  const terms = queryTerms(state.query);
  if (!terms.length) return true;
  if (terms.length > MAX_SEARCH_TERMS) return false;
  if (typos && terms.length > MAX_FUZZY_TERMS) return false;
  const compact = text.replace(/-/g, '');
  const list = typos ? words(text) : [];
  return terms.every(
    (term) =>
      hasTerm(text, term) ||
      hasTerm(compact, term.replace(/-/g, '')) ||
      (typos && term.length >= TYPO_MIN_LENGTH && termDistance(term, list, 1) <= 1),
  );
}

/** Indexes of matching tools, in registry order. */
export function filterTools(tools: readonly FilterableTool[], state: FilterState): number[] {
  return searchTools(tools.map(searchItem), state).matches;
}

/** What searchTools() matches: a tool's searchText() and its chip fields. */
export interface SearchItem {
  search: string;
  category: string;
  roles: readonly string[];
  /** Tool status ('beta' | 'stable'), used by the status filter chips. */
  status?: string;
  /** The tool's name: "Did you mean" prefers a tool whose name holds the word it is close to. */
  name?: string;
}

export const searchItem = (tool: FilterableTool): SearchItem => ({
  search: searchText(tool),
  category: tool.category,
  roles: tool.roles,
  status: tool.status,
  name: tool.name,
});

export interface SearchResult {
  /** Indexes of the matching tools, in registry order. */
  matches: number[];
  /** True when nothing matched exactly and `matches` allows one typo per word. */
  typo: boolean;
  /** When nothing matches: up to three close tools for "Did you mean", ignoring the chips. */
  suggestions: number[];
}

/**
 * Exact matches first. With none, words of four or more letters may be one typo away (an extra,
 * missing, wrong or swapped letter: "crontba" finds crontab). With still none, suggest the closest
 * tools: the chips' matches dropped, then up to two edits per word (see suggestTools()).
 */
export function searchTools(items: readonly SearchItem[], typed: FilterState): SearchResult {
  if (isQueryTooLong(typed.query)) return { matches: [], typo: false, suggestions: [] };
  const state = { ...typed, query: withoutTaskWords(items.map((item) => item.search), typed.query) };
  const pick = (typos: boolean, s: FilterState = state) =>
    items.flatMap((item, i) => (matchesTool(item.search, item.category, item.roles, s, typos, item.status ?? '') ? [i] : []));
  const exact = pick(false);
  if (exact.length || !normalize(state.query)) return { matches: exact, typo: false, suggestions: [] };
  const typo = pick(true);
  if (typo.length) return { matches: typo, typo: true, suggestions: [] };
  return { matches: [], typo: false, suggestions: suggestTools(items, state.query) };
}

/**
 * Up to `limit` tools closest to the query, ignoring chips; [] when none is close enough.
 * A word of six or more letters may be two edits away. One of four or five letters may be one,
 * or two when another word of the query is in the tool exactly ("grate expectations"): alone, two
 * edits fit almost any short word ("yaml" is two from "wall"). Alone, a word two edits away must
 * also start with the same three letters: "cronjob" is close to "crontab", but "sqlite" is not to
 * "suite", nor "upsert" to "insert" (#207). Ties go to the tool whose name holds
 * the words the query is close to ("parket" → the Parquet viewer, not "part" in a summary), then
 * to registry order.
 */
export function suggestTools(items: readonly SearchItem[], query: string, limit = 3): number[] {
  if (isQueryTooLong(query)) return [];
  const terms = queryTerms(query);
  if (!terms.length || terms.length > MAX_FUZZY_TERMS) return [];
  const all: FilterState = { query, category: '', role: '' };
  for (const typos of [false, true]) {
    const found = items.flatMap((item, i) => (matchesTool(item.search, '', [], all, typos) ? [i] : []));
    if (found.length) return found.slice(0, limit);
  }
  return items
    .flatMap((item, i) => {
      const list = words(item.search);
      const exact = terms.map((term) => hasTerm(item.search, term));
      const anchored = exact.includes(true);
      const distances = terms.map((term, k) => {
        if (exact[k]) return 0;
        if (term.length < TYPO_MIN_LENGTH) return 3;
        if (anchored) return termDistance(term, list, 2);
        const start = term.slice(0, SAME_START);
        return Math.min(
          termDistance(term, list, 1) === 1 ? 1 : 3,
          termDistance(term, list.filter((word) => word.startsWith(start)), 2),
        );
      });
      if (distances.some((d, k) => d > suggestionEdits(terms[k]!, anchored))) return [];
      const name = (item.name ?? '').toLowerCase();
      const nameWords = words(name);
      const inName = terms.filter((term, k) => {
        const d = distances[k]!;
        return d === 0 ? hasTerm(name, term) : termDistance(term, nameWords, d) <= d;
      }).length;
      return [{ i, total: distances.reduce((sum, d) => sum + d, 0), inName }];
    })
    .sort((a, b) => a.total - b.total || b.inName - a.inName || a.i - b.i)
    .slice(0, limit)
    .map((r) => r.i);
}

/** Letters that must be right at the start of a word two edits away: see suggestTools(). */
const SAME_START = 3;

/** Longest query word held to one edit in suggestions, unless another word matches exactly. */
const SHORT_WORD_MAX = 5;

/** Edits a query word may be from a tool to suggest it: see suggestTools(). */
const suggestionEdits = (term: string, anchored: boolean): number =>
  term.length <= SHORT_WORD_MAX && !anchored ? 1 : 2;

/** Shortest query word that may carry a typo: shorter ones ("sql", "dbt") must match exactly. */
const TYPO_MIN_LENGTH = 4;

const words = (text: string): string[] => [...new Set(text.split(/[^a-z0-9_]+/).filter(Boolean))];

/**
 * Fewest edits from `term` to a word of the text, or to the start of one (a word still being typed:
 * "timestmp" finds "timestamp"). Stops counting above `max`.
 * The start of a word counts only when at least TYPO_MIN_LENGTH letters of the term are right.
 * With fewer, almost any word fits: "excel" is two edits from the "expl" of "explain" (#137).
 */
function termDistance(term: string, list: readonly string[], max: number): number {
  let best = max + 1;
  const startMax = Math.min(max, term.length - TYPO_MIN_LENGTH);
  for (const word of list) {
    best = Math.min(best, editDistance(term, word, max));
    for (let n = term.length - 1; startMax > 0 && n <= term.length + 1; n++) {
      if (n >= word.length) break;
      const d = editDistance(term, word.slice(0, n), startMax);
      if (d <= startMax) best = Math.min(best, d);
    }
    if (best === 0) break;
  }
  return best;
}

/**
 * Damerau-Levenshtein distance, optimal string alignment variant: insertions, deletions,
 * substitutions and swaps of two neighbouring letters each cost 1. Returns `max + 1` as soon as
 * the distance must exceed `max`.
 */
export function editDistance(a: string, b: string, max = Infinity): number {
  if (activeWork) activeWork.editDistanceCalls += 1;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2]! + 1);
      row.push(d);
      rowMin = Math.min(rowMin, d);
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = row;
  }
  return Math.min(prev[b.length]!, max + 1);
}

/** Unique values in first-seen order, so chips follow registry order and never need hardcoding. */
export function uniqueInOrder<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

/** Status line for the screen-reader live region and the visible count. */
export function resultLabel(shown: number, total: number): string {
  if (shown === total) return `Showing all ${total} tools`;
  if (shown === 0) return `No tools match (${total} available)`;
  return `Showing ${shown} of ${total} tools`;
}

/** What quick-open ranks: the ID, the name, the searchText() and the keywords of one tool. */
export interface RankableTool {
  id: string;
  name: string;
  search: string;
  /** The tool's keywords as keywordText() joins them. */
  keywords?: string;
}

/** Between keywords in RankableTool.keywords: a character no query has, so a keyword ends there. */
const KEYWORD_SEPARATOR = '|';

/** A tool's keywords for RankableTool.keywords and the pages' data-keywords: lower-cased, joined. */
export const keywordText = (keywords: readonly string[] | undefined): string =>
  (keywords ?? []).join(KEYWORD_SEPARATOR).toLowerCase();

const compact = (s: string): string => s.toLowerCase().replace(/[\s-]+/g, '');

/**
 * How well a tool matches a quick-open query; lower is better, -1 is no match.
 * 0 the exact ID ("sql04", "SQL-04"), 1 an ID prefix ("sql"), 2 a name prefix, 3 a word of the
 * name starts with the query, 4 the query as typed is in the keywords ("parquet to csv"), 5 every
 * term is, in any order ("time unix"), 6 any other match of every term (category, summary).
 */
export function quickOpenScore(tool: RankableTool, query: string): number {
  const q = normalize(query);
  if (!q) return 6;
  if (!matchesTool(tool.search, '', [], { query: q, category: '', role: '' })) return -1;
  const id = compact(tool.id);
  const cq = compact(q);
  if (id === cq) return 0;
  if (id.startsWith(cq)) return 1;
  const name = tool.name.toLowerCase();
  if (name.startsWith(q)) return 2;
  if (name.split(/[^a-z0-9]+/).some((word) => word && word.startsWith(q))) return 3;
  const keywords = tool.keywords ?? '';
  if (keywords.includes(q)) return 4;
  if (keywords && queryTerms(q).every((term) => keywords.includes(term))) return 5;
  return 6;
}

/**
 * Indexes of the tools that match, best first. Among tools with the query in their keywords, one
 * that has it as a whole keyword comes first: "timestamp" is the Unix Epoch Converter's, while the
 * UTC converter has only "convert timestamp". Other ties keep registry order.
 */
export function rankTools(tools: readonly RankableTool[], query: string): number[] {
  if (isQueryTooLong(query)) return [];
  const q = normalize(query);
  return tools
    .map((tool, i) => {
      const score = quickOpenScore(tool, query);
      const part = score === 4 && !(tool.keywords ?? '').split(KEYWORD_SEPARATOR).includes(q) ? 1 : 0;
      return { i, score, part };
    })
    .filter((r) => r.score >= 0)
    .sort((a, b) => a.score - b.score || a.part - b.part || a.i - b.i)
    .map((r) => r.i);
}

/**
 * Ranks one-typo matches so a tool whose name starts with the intended word ("jsno" → JSON
 * Formatter) comes ahead of a tool that only mentions it in keywords or its summary (JWT Inspector).
 */
function rankTypoMatches(tools: readonly RankableTool[], indexes: readonly number[], query: string): number[] {
  const terms = queryTerms(query);
  if (!terms.length) return [...indexes];
  const near = (term: string, list: readonly string[]) =>
    list.some((w) => hasTerm(w, term)) || (term.length >= TYPO_MIN_LENGTH && termDistance(term, list, 1) <= 1);
  return indexes
    .map((i) => {
      const tool = tools[i]!;
      const nameWords = words(tool.name.toLowerCase());
      const firstWord = nameWords.length ? [nameWords[0]!] : [];
      const keywordWords = words(tool.keywords ?? '');
      const tier = Math.max(
        ...terms.map((term) => {
          if (firstWord.length && near(term, firstWord)) return 0;
          if (near(term, nameWords)) return 1;
          if (near(term, keywordWords)) return 2;
          return 3;
        }),
      );
      return { i, tier };
    })
    .sort((a, b) => a.tier - b.tier || a.i - b.i)
    .map((r) => r.i);
}

/**
 * Quick-open's list: rankTools() matches, best first. With none, the one-typo matches ranked by
 * name/keyword closeness, then the "Did you mean" suggestions (`suggested: true`).
 */
export function quickOpenResults(tools: readonly RankableTool[], typed: string): { shown: number[]; suggested: boolean } {
  if (isQueryTooLong(typed)) return { shown: [], suggested: false };
  const query = withoutTaskWords(tools.map((tool) => tool.search), typed);
  const ranked = rankTools(tools, query);
  if (ranked.length || !normalize(query)) return { shown: ranked, suggested: false };
  const result = searchTools(
    tools.map((tool) => ({ search: tool.search, category: '', roles: [], name: tool.name })),
    { query, category: '', role: '' },
  );
  return result.matches.length
    ? { shown: rankTypoMatches(tools, result.matches, query), suggested: false }
    : { shown: result.suggestions, suggested: result.suggestions.length > 0 };
}

/** Home ranks exact matches, typo matches and suggestions the same way as Quick-Open. */
export function homeSearchResults(items: readonly (RankableTool & SearchItem)[], typed: FilterState): SearchResult {
  if (isQueryTooLong(typed.query)) return { matches: [], typo: false, suggestions: [] };
  const state = { ...typed, query: withoutTaskWords(items.map((item) => item.search), typed.query) };
  const result = searchTools(items, state);
  if (!state.query.trim() || !result.matches.length) return result;
  if (result.typo) return { ...result, matches: rankTypoMatches(items, result.matches, state.query) };
  const matches = result.matches;
  const order = rankTools(matches.map((i) => items[i]!), state.query);
  return { ...result, matches: order.map((i) => matches[i]!) };
}

/** Status line when nothing matches but some tools are close. */
export function suggestionLabel(names: readonly string[]): string {
  return `No tools match. Did you mean ${names.join(', ')}?`;
}
