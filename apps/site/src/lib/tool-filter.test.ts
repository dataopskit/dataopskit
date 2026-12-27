import { describe, expect, it } from 'vitest';
import {
  editDistance,
  filterTools,
  homeSearchResults,
  keywordText,
  MAX_SEARCH_QUERY_CHARS,
  measureSearchWork,
  quickOpenResults,
  quickOpenScore,
  rankTools,
  resultLabel,
  searchItem,
  searchText,
  suggestionLabel,
  uniqueInOrder,
  type FilterableTool,
  type RankableTool,
} from './tool-filter.ts';
import { CATEGORY_LABELS, LIVE_TOOLS } from './registry.ts';

const tools: FilterableTool[] = [
  {
    id: 'NET-01',
    name: 'IPv4 CIDR Calculator',
    summary: 'Network, broadcast and usable hosts.',
    category: 'networking',
    categoryLabel: 'Networking',
    roles: ['P', 'S'],
  },
  {
    id: 'SNF-01',
    name: 'Snowflake Warehouse Idle Credits',
    summary: 'Idle credits from metering history.',
    category: 'snowflake',
    categoryLabel: 'Snowflake',
    roles: ['D', 'P', 'A'],
  },
  {
    id: 'DAT-03',
    name: 'Parquet, CSV & JSON Viewer',
    summary: 'Preview files locally.',
    category: 'data',
    categoryLabel: 'Data & files',
    roles: ['D', 'A'],
  },
];

const all = { query: '', category: '', role: '' };

describe('filterTools', () => {
  it('returns every tool with no query or chips', () => {
    expect(filterTools(tools, all)).toEqual([0, 1, 2]);
  });

  it('matches name, ID, category label and summary, case-insensitively', () => {
    expect(filterTools(tools, { ...all, query: 'cidr' })).toEqual([0]);
    expect(filterTools(tools, { ...all, query: 'snf-01' })).toEqual([1]);
    expect(filterTools(tools, { ...all, query: 'DATA & FILES' })).toEqual([2]);
    expect(filterTools(tools, { ...all, query: 'metering' })).toEqual([1]);
  });

  it('matches IDs without the hyphen', () => {
    expect(filterTools(tools, { ...all, query: 'dat03' })).toEqual([2]);
  });

  it('requires every term, ignoring extra whitespace', () => {
    expect(filterTools(tools, { ...all, query: '  idle   snowflake ' })).toEqual([1]);
    expect(filterTools(tools, { ...all, query: 'idle cidr' })).toEqual([]);
  });

  it('combines category and role chips with the query', () => {
    expect(filterTools(tools, { ...all, category: 'data' })).toEqual([2]);
    expect(filterTools(tools, { ...all, role: 'P' })).toEqual([0, 1]);
    expect(filterTools(tools, { query: 'credits', category: '', role: 'S' })).toEqual([]);
    expect(filterTools(tools, { query: '', category: 'networking', role: 'A' })).toEqual([]);
  });
});

describe('uniqueInOrder', () => {
  it('keeps first-seen order', () => {
    expect(uniqueInOrder(['data', 'sql', 'data', 'net'])).toEqual(['data', 'sql', 'net']);
  });
});

describe('resultLabel', () => {
  it('describes all, some and none', () => {
    expect(resultLabel(9, 9)).toBe('Showing all 9 tools');
    expect(resultLabel(2, 9)).toBe('Showing 2 of 9 tools');
    expect(resultLabel(0, 9)).toBe('No tools match (9 available)');
  });
});

describe('quick-open ranking (issue #69)', () => {
  const rankable: RankableTool[] = [
    ...tools,
    {
      id: 'SQL-07',
      name: 'Schema to DDL',
      summary: 'Draft CREATE TABLE statements for a SQL dialect.',
      category: 'sql',
      categoryLabel: 'SQL & databases',
      roles: ['D'],
    },
    {
      id: 'SQL-04',
      name: 'SQL Studio',
      summary: 'Run SQL on a local file.',
      category: 'sql',
      categoryLabel: 'SQL & databases',
      roles: ['D', 'A'],
    },
    {
      id: 'ORC-01',
      name: 'Scheduler Cron Lab',
      summary: 'Read a cron expression.',
      category: 'orchestration',
      categoryLabel: 'Orchestration & time',
      roles: ['D', 'P'],
    },
  ].map((t) => ({ id: t.id, name: t.name, search: searchText(t) }));
  const ids = (query: string) => rankTools(rankable, query).map((i) => rankable[i]!.id);

  it('lists every tool in registry order for an empty query', () => {
    expect(ids('')).toEqual(['NET-01', 'SNF-01', 'DAT-03', 'SQL-07', 'SQL-04', 'ORC-01']);
    expect(ids('   ')).toHaveLength(rankable.length);
  });

  it('puts the exact ID first, with or without the hyphen and in any case', () => {
    for (const q of ['SQL-04', 'sql-04', 'sql04', ' Sql04 ']) expect(ids(q)[0]).toBe('SQL-04');
    expect(quickOpenScore(rankable[4]!, 'sql-04')).toBe(0);
  });

  it('ranks an ID prefix above a name or category match', () => {
    // "sql" is an ID prefix of SQL-07 and SQL-04, and only a name or summary word of others.
    expect(ids('sql').slice(0, 2)).toEqual(['SQL-07', 'SQL-04']);
  });

  it('ranks a name prefix above a word inside the name, then other matches', () => {
    // ID prefixes (SNF, SQL), then a name prefix (Scheduler…), then summary-only matches.
    expect(ids('s')).toEqual(['SNF-01', 'SQL-07', 'SQL-04', 'ORC-01', 'NET-01', 'DAT-03']);
    expect(quickOpenScore(rankable[4]!, 'studio')).toBe(3);
    expect(quickOpenScore(rankable[4]!, 'sql stu')).toBe(2);
    expect(quickOpenScore(rankable[5]!, 'cron')).toBe(3);
    expect(quickOpenScore(rankable[5]!, 'orchestration')).toBe(6);
  });

  it('matches category labels and summaries, and drops tools that miss any term', () => {
    expect(ids('orchestration')).toEqual(['ORC-01']);
    expect(ids('metering')).toEqual(['SNF-01']);
    expect(ids('sql dialect')).toEqual(['SQL-07']);
    expect(ids('zzz')).toEqual([]);
    expect(quickOpenScore(rankable[0]!, 'zzz')).toBe(-1);
  });

  it('keeps registry order among equal scores', () => {
    // "Data & files" and "SQL & databases" match equally; registry order decides.
    expect(ids('data')).toEqual(['DAT-03', 'SQL-07', 'SQL-04']);
  });
});

describe('quick-open over the live registry (#124: IDs are hidden from cards, still searchable)', () => {
  const live: RankableTool[] = LIVE_TOOLS.map((t) => ({
    id: t.id,
    name: t.name,
    search: searchText({ ...t, categoryLabel: CATEGORY_LABELS[t.category] }),
  }));
  const first = (query: string) => live[rankTools(live, query)[0]!]!.id;

  it('ranks every live tool first for its exact ID, with or without the hyphen', () => {
    for (const tool of live) {
      expect(first(tool.id), tool.id).toBe(tool.id);
      expect(first(tool.id.toLowerCase().replace('-', '')), tool.id).toBe(tool.id);
    }
    expect(first('snf01')).toBe('SNF-01');
    expect(first('SQL-04')).toBe('SQL-04');
  });

  it('files the SQL tools under SQL & databases, and data files under Data & files', () => {
    const category = (id: string) => LIVE_TOOLS.find((t) => t.id === id)?.category;
    for (const id of ['SQL-04', 'SQL-07', 'SQL-12']) expect(category(id), id).toBe('sql');
    for (const id of ['DAT-01', 'DAT-02', 'DAT-03', 'DAT-12']) expect(category(id), id).toBe('data');
  });
});

describe('editDistance (Damerau-Levenshtein, optimal string alignment)', () => {
  it('counts insertions, deletions, substitutions and neighbour swaps as one edit each', () => {
    expect(editDistance('crontab', 'crontab')).toBe(0);
    expect(editDistance('crontab', 'crontabs')).toBe(1);
    expect(editDistance('crontab', 'cronab')).toBe(1);
    expect(editDistance('crontab', 'crontub')).toBe(1);
    expect(editDistance('crontab', 'crontba')).toBe(1);
    expect(editDistance('great', 'grate')).toBe(2);
    expect(editDistance('', 'abc')).toBe(3);
  });

  it('stops counting above the limit', () => {
    expect(editDistance('kubernetes', 'crontab', 1)).toBe(2);
    expect(editDistance('a', 'abcdef', 2)).toBe(3);
  });
});

describe('search over the live registry (#187)', () => {
  const live = LIVE_TOOLS.map((t) => ({ ...t, categoryLabel: CATEGORY_LABELS[t.category] }));
  const items = live.map(searchItem);
  const rankable: RankableTool[] = live.map((t) => ({
    id: t.id,
    name: t.name,
    search: searchText(t),
    keywords: keywordText(t.keywords),
  }));
  const liveItems = items.map((item, i) => ({ ...item, ...rankable[i]! }));
  const home = (query: string, chips: Partial<typeof all> = {}) => homeSearchResults(liveItems, { ...all, ...chips, query });
  const homeIds = (query: string) => home(query).matches.map((i) => live[i]!.id);
  const quick = (query: string) => {
    const r = quickOpenResults(rankable, query);
    return { ids: r.shown.map((i) => live[i]!.id), suggested: r.suggested };
  };

  // Words an engineer types instead of a tool's name, and the tool quick-open should put first.
  const queries: [string, string][] = [
    ['crontab', 'ORC-01'],
    ['cron schedule', 'ORC-01'],
    ['timestamp', 'ORC-04'],
    ['unix time', 'ORC-04'],
    ['epoch', 'ORC-04'],
    ['timezone', 'ORC-03'],
    ['daylight saving', 'ORC-03'],
    ['duckdb', 'SQL-04'],
    ['query csv', 'SQL-04'],
    ['compare', 'DAT-07'],
    ['diff', 'DAT-07'],
    ['reconcile', 'DAT-07'],
    ['cost', 'SNF-01'],
    ['warehouse cost', 'SNF-01'],
    ['finops', 'SNF-01'],
    ['great expectations', 'DAT-12'],
    ['dbt test', 'DAT-12'],
    ['soda', 'DAT-12'],
    ['type mapping', 'SQL-13'],
    ['create table', 'SQL-07'],
    ['ndjson', 'DAT-03'],
    ['null count', 'DAT-01'],
    ['bearer token', 'IDN-01'],
    ['base64', 'SWE-01'],
    ['base 64', 'SWE-01'],
    ['url encode', 'SWE-01'],
    ['json format', 'DAT-02'],
    ['excel to sql', 'DAT-20'],
    ['spreadsheet paste', 'DAT-20'],
    ['compare csv', 'DAT-07'],
    ['cron expression', 'ORC-01'],
    ['sha256', 'SWE-04'],
    ['uuid', 'SWE-04'],
    ['ulid', 'SWE-04'],
    ['pagination', 'SWE-08'],
    ['graphql', 'SWE-08'],
    ['link header', 'SWE-08'],
    ['netmask', 'NET-01'],
    ['private ip', 'NET-02'],
    ['overlapping cidr', 'NET-03'],
    ['burn rate', 'OBS-03'],
    ['strftime', 'SQL-12'],
    ['time travel', 'DBX-07'],
    ['manifest.json', 'ORC-11'],
    ['execution date', 'ORC-02'],
    ['json lint', 'DAT-02'],
    ['json', 'DAT-02'],
    ['unix', 'ORC-04'],
    ['csv', 'DAT-19'],
    // Tasks, in the words people use for them (#103).
    ['parquet to csv', 'DAT-04'],
    ['csv to parquet', 'DAT-04'],
    ['csv to json', 'DAT-04'],
    ['json to csv', 'DAT-04'],
    ['flatten json', 'DAT-05'],
    ['json to parquet', 'DAT-04'],
    ['convert csv', 'DAT-04'],
    ['convert parquet', 'DAT-04'],
    ['jsonl', 'DAT-04'],
    ['parquet viewer', 'DAT-03'],
    ['open parquet', 'DAT-03'],
    // "Check", "read" and "format" are how people ask for these (#218).
    ['read parquet', 'DAT-03'],
    ['read csv', 'DAT-03'],
    ['check json', 'DAT-02'],
    ['format json', 'DAT-02'],
    ['validate json', 'DAT-02'],
    ['check yaml', 'SWE-07'],
    ['validate yaml', 'SWE-07'],
    // Duplicate Finder came after this list and is the closer fit for the word alone (#207).
    ['duplicates', 'DAT-22'],
    ['duplicate rows', 'DAT-22'],
    ['duplicate keys', 'DAT-18'],
    ['find duplicates', 'DAT-22'],
    ['sql join duplicates', 'DAT-18'],
    ['csv validator', 'DAT-19'],
    ['validate csv', 'DAT-19'],
    ['csv encoding checker', 'DAT-19'],
    ['missing values', 'DAT-01'],
    ['missing value checker', 'DAT-01'],
    ['csv analyzer', 'DAT-01'],
    ['dbt manifest viewer', 'ORC-11'],
    ['compare dbt manifests', 'ORC-11'],
    ['dbt manifest diff', 'ORC-11'],
    ['create table from csv', 'SQL-07'],
    // SQL Studio puts files together with UNION or JOIN and downloads the result; the rule
    // generator marks columns that are never NULL and never repeat as candidate keys (#137).
    ['merge files', 'SQL-04'],
    ['merge csv files', 'SQL-04'],
    ['combine files', 'SQL-04'],
    ['union', 'SQL-04'],
    ['primary key', 'DAT-12'],
    ['json diff', 'SWE-03'],
    ['yaml diff', 'SWE-03'],
    ['compare two lists', 'DAT-21'],
    ['list diff', 'DAT-21'],
    ['sql in list', 'DAT-21'],
    ['epoch ms', 'ORC-04'],
    ['unnest', 'DAT-05'],
    ['partition', 'DAT-23'],
    ['missing partitions', 'DAT-23'],
    ['aws partition', 'CLD-03'],
    ['spreadsheet', 'DAT-20'],
  ];

  it.each(queries)('quick-open puts the right tool first for "%s"', (query, id) => {
    expect(quick(query)).toEqual({ ids: expect.arrayContaining([id]), suggested: false });
    expect(quick(query).ids[0]).toBe(id);
    expect(homeIds(query)).toEqual(quick(query).ids);
  });

  it.each(queries)('the home filter shows the right tool for "%s"', (query, id) => {
    expect(homeIds(query)).toContain(id);
    expect(home(query).typo).toBe(false);
  });

  it('offers the file converter beside the time converters for "convert" (#103, #15)', () => {
    expect(quick('convert').ids).toEqual(expect.arrayContaining(['ORC-03', 'ORC-04', 'DAT-04']));
    expect(homeIds('convert')).toEqual(quick('convert').ids);
  });

  it('ranks a tool with the phrase itself above one with only its words (#15)', () => {
    // The viewer has all three words and comes first in the registry; the converter has the phrase.
    expect(quick('parquet to csv').ids).toEqual(expect.arrayContaining(['DAT-04', 'DAT-03']));
    expect(quick('parquet to csv').ids[0]).toBe('DAT-04');
  });

  it('ignores filler words, unless the query has nothing else (#103)', () => {
    expect(quick('query my csv with sql').ids).toEqual(quick('query csv sql').ids);
    expect(quick('query my csv with sql').ids[0]).toBe('SQL-04');
    // A tool's own name still ranks by its full text, filler word included.
    expect(quick('schema to ddl').ids[0]).toBe('SQL-07');
    // "to" alone is still a search, not an empty one.
    expect(homeIds('to').length).toBeGreaterThan(0);
    expect(homeIds('to').length).toBeLessThan(live.length);
  });

  it('finds nothing for tasks no tool does yet, so the page offers "Suggest a tool" (#103)', () => {
    for (const query of ['xlsx', 'sql formatter', 'regex', 'xml']) {
      expect(home(query).matches, query).toEqual([]);
      expect(quick(query).ids, query).toEqual([]);
    }
  });

  it('never suggests that .xlsx workbooks open directly, while Excel paste queries find Paste to Table', () => {
    for (const query of ['xlsx', 'open xlsx', 'read xlsx', 'xlsx to csv', 'csv to xlsx']) {
      expect(home(query), query).toEqual({ matches: [], typo: false, suggestions: [] });
      expect(quick(query), query).toEqual({ ids: [], suggested: false });
    }
    for (const query of ['excel', 'excel to sql', 'excel paste', 'spreadsheet paste']) {
      expect(quick(query).ids[0], query).toBe('DAT-20');
      expect(homeIds(query), query).toEqual(quick(query).ids);
    }
  });

  it('finds nothing for MD5, which the Hash & UUID Workbench does not have (#137)', () => {
    for (const query of ['md5', 'MD5', 'md5 hash', 'md5 checksum', 'md5sum']) {
      expect(home(query), query).toEqual({ matches: [], typo: false, suggestions: [] });
      expect(quick(query), query).toEqual({ ids: [], suggested: false });
    }
  });

  it('matches a word of three letters or fewer only at the start of a word (#207)', () => {
    // "har" is inside "varchar" and "to_char"; no tool reads HAR files.
    for (const query of ['har', 'HAR', 'har file']) {
      expect(home(query), query).toEqual({ matches: [], typo: false, suggestions: [] });
      expect(quick(query), query).toEqual({ ids: [], suggested: false });
    }
    // Short words that do start one still match, and so do IDs without the hyphen.
    for (const [query, id] of [['arn', 'CLD-03'], ['jwt', 'IDN-01'], ['dbt', 'ORC-11'], ['scd', 'DAT-24'], ['slo', 'OBS-03'], ['s3', 'DAT-23'], ['bom', 'DAT-19']] as const) {
      expect(quick(query).ids, query).toContain(id);
      expect(homeIds(query), query).toEqual(quick(query).ids);
    }
    expect(quick('snf01').ids).toEqual(['SNF-01']);
    // Longer words may still sit inside one: "netmask", "timezone".
    expect(quick('mask').ids).toContain('NET-01');
    expect(quick('zone').ids).toContain('ORC-03');
  });

  it('suggests no tool two edits away unless the word starts the same (#207)', () => {
    // "sqlite" is two edits from "suite" and "split", "upsert" from "insert" and "assert".
    for (const query of ['sqlite', 'upsert']) {
      expect(home(query), query).toEqual({ matches: [], typo: false, suggestions: [] });
      expect(quick(query), query).toEqual({ ids: [], suggested: false });
    }
    // Close words that do start the same are still offered.
    expect(quick('cronjob')).toEqual({ ids: ['ORC-01'], suggested: true });
    expect(quick('parket').ids[0]).toBe('DAT-03');
  });

  it('offers only the one tool that does part of the task for "merge files" and "primary key" (#137)', () => {
    expect(homeIds('merge files')).toEqual(['SQL-04']);
    expect(homeIds('primary key')).toEqual(['DAT-12']);
    expect(homeIds('primary keys')).toEqual(['DAT-12']);
  });

  it('matches a typo against the start of a word only when four letters are right (#137)', () => {
    // Five letters, two edits: "regex" is not a way to type "range" or "reg…".
    for (const query of ['regex', 'pivot', 'hello']) expect(quick(query), query).toEqual({ ids: [], suggested: false });
    // One typo in a word still being typed is found from the fifth letter.
    expect(quick('cornt').ids).toContain('ORC-01');
    expect(quick('tiemz').ids).toContain('ORC-03');
    // Whole words keep both edits, short ones included: "grate" finds "great".
    expect(quick('grate expectations').ids).toEqual(['DAT-12']);
  });

  it('skips a word like "find" or "read" only when nothing matches with it (#137)', () => {
    expect(quick('find idle snowflake credits')).toEqual({ ids: ['SNF-01'], suggested: false });
    expect(quick('read jwt')).toEqual({ ids: ['IDN-01'], suggested: false });
    expect(quick('what is cidr').ids).toEqual(quick('cidr').ids);
    expect(quick('show crontba').ids).toEqual(quick('crontba').ids);
    for (const query of ['find idle snowflake credits', 'read jwt', 'what is cidr']) {
      expect(homeIds(query), query).toEqual(quick(query).ids);
    }
    // "open" is in the viewer's own keywords, so it still counts.
    expect(quick('open parquet').ids.length).toBeLessThan(quick('parquet').ids.length);
    // A chip that hides the match still leaves it as a suggestion.
    expect(home('read jwt', { category: 'networking' }).suggestions.map((i) => live[i]!.id)).toEqual(['IDN-01']);
    // The verb never brings a tool for something no tool does.
    for (const query of ['find md5', 'read xlsx', 'make jwt']) expect(quick(query).ids, query).toEqual([]);
  });

  it('finds every catalog word through any single typo (#137)', () => {
    const holders = new Map<string, number[]>();
    items.forEach((item, i) => {
      for (const word of new Set(item.search.split(/[^a-z0-9_]+/))) {
        if (word.length >= 5) holders.set(word, [...(holders.get(word) ?? []), i]);
      }
    });
    expect(holders.size).toBeGreaterThan(300);
    for (const [word, tools] of holders) {
      const at = Math.floor(word.length / 2);
      const typos = [
        word.slice(0, at) + word.slice(at + 1), // missing letter
        word.slice(0, at) + word[at] + word.slice(at), // extra letter
        word.slice(0, at - 1) + word[at] + word[at - 1] + word.slice(at + 1), // swapped letters
        `${word.slice(0, at)}q${word.slice(at + 1)}`, // wrong letter
      ];
      for (const typo of typos) {
        const result = home(typo);
        // A typo that spells another catalog word exactly is that word, not a typo.
        if (result.matches.length && !result.typo) continue;
        expect(result.matches, `${typo} for ${word}`).toEqual(expect.arrayContaining(tools));
      }
    }
  });

  it('gives every live tool lower-case, unique keywords', () => {
    for (const tool of LIVE_TOOLS) {
      const keywords: readonly string[] = tool.keywords ?? [];
      expect(keywords.length, tool.id).toBeGreaterThanOrEqual(5);
      for (const k of keywords) expect(k, tool.id).toBe(k.toLowerCase().trim());
      expect(new Set(keywords).size, tool.id).toBe(keywords.length);
    }
  });

  it('finds a tool through one typo when nothing matches exactly', () => {
    const typos: [string, string][] = [
      ['crontba', 'ORC-01'], // swapped letters
      ['timestmp', 'ORC-04'], // missing letter
      ['reconcille', 'DAT-07'], // extra letter
      ['tinezone', 'ORC-03'], // wrong letter
      ['parqet', 'DAT-03'],
    ];
    for (const [query, id] of typos) {
      expect(home(query).typo, query).toBe(true);
      expect(homeIds(query), query).toContain(id);
      expect(quick(query).ids, query).toContain(id);
      expect(quick(query).suggested, query).toBe(false);
    }
  });

  it('allows no typo in short words or when something matches exactly', () => {
    // "dbz" is one edit from "dbt", but three letters must match exactly.
    expect(homeIds('dbz')).toEqual([]);
    // "cost" matches SNF-01 exactly, so tools one edit away ("host") stay out.
    expect(homeIds('cost')).toEqual(['SNF-01']);
  });

  it('suggests the closest tools, at most three, when nothing matches even with one typo', () => {
    expect(quick('cronjob')).toEqual({ ids: ['ORC-01'], suggested: true });
    expect(home('cronjob').suggestions.map((i) => live[i]!.id)).toEqual(['ORC-01']);
    expect(quick('grate expectations')).toEqual({ ids: ['DAT-12'], suggested: true });
    expect(home('parquett csvv').suggestions.length).toBeLessThanOrEqual(3);
  });

  it('lists the UTC converter and the date format translator after the Unix one for "timestamp"', () => {
    for (const query of ['timestamp', 'Timestamp']) {
      // "timestamp" is a whole keyword of the Unix converter, and part of the other two's phrases.
      expect(quick(query).ids.slice(0, 3), query).toEqual(['ORC-04', 'ORC-03', 'SQL-12']);
      expect(homeIds(query), query).toEqual(quick(query).ids);
      expect(home(query).typo, query).toBe(false);
    }
    expect(quick('unix timestamp').ids[0]).toBe('ORC-04');
    expect(quick('convert timestamp').ids[0]).toBe('ORC-03');
    expect(quick('timestamp format').ids[0]).toBe('SQL-12');
  });

  it('suggests the tool whose name holds the near word first (#187: "parket")', () => {
    // "parket" is two edits from "parquet" and from "part", so the names break the tie.
    expect(quick('parket')).toEqual({ ids: expect.arrayContaining(['DAT-03']), suggested: true });
    expect(quick('parket').ids[0]).toBe('DAT-03');
    expect(home('parket').suggestions[0]).toBe(live.findIndex((t) => t.id === 'DAT-03'));
  });

  it('allows a word of four or five letters one edit in suggestions, unless another word matches', () => {
    // Two edits fit almost any short word: "helm" is two from "help" / "wall" etc.
    for (const query of ['helm', 'grpc', 'avro']) {
      expect(quick(query), query).toEqual({ ids: [], suggested: false });
      expect(home(query), query).toEqual({ matches: [], typo: false, suggestions: [] });
    }
    // YAML, YML and TOML now match SWE-07 directly.
    for (const query of ['yaml', 'yml', 'toml', 'yaml to json', 'pyproject.toml']) {
      expect(quick(query).ids[0], query).toBe('SWE-07');
    }
    // One edit still suggests, and so do two beside a word that matches exactly.
    expect(quick('cronjob')).toEqual({ ids: ['ORC-01'], suggested: true });
    expect(quick('grate expectations')).toEqual({ ids: ['DAT-12'], suggested: true });
  });

  it('suggests nothing for a query far from every tool', () => {
    expect(quick('kubernetes')).toEqual({ ids: [], suggested: false });
    expect(home('kubernetes')).toEqual({ matches: [], typo: false, suggestions: [] });
  });

  it('suggests matches the chips hide, so a narrow chip never leaves the user stuck', () => {
    const r = home('crontab', { category: 'networking' });
    expect(r.matches).toEqual([]);
    expect(r.suggestions.map((i) => live[i]!.id)).toEqual(['ORC-01']);
  });

  it('ranks typo matches by name closeness so "jsno" puts JSON Formatter ahead of JWT Inspector in both searches', () => {
    expect(quick('jsno').ids[0]).toBe('DAT-02');
    expect(quick('jsno').suggested).toBe(false);
    expect(home('jsno').typo).toBe(true);
    expect(homeIds('jsno')).toEqual(quick('jsno').ids);
    expect(homeIds('jsno')[0]).toBe('DAT-02');
  });

  it('bounds search work on long text and many-term queries without running edit distance', () => {
    const baseWord = 'unrecognizedword ';
    for (const chars of [320, 3_200, 8_000, 20_000]) {
      const longQuery = baseWord.repeat(Math.ceil(chars / baseWord.length)).slice(0, chars);
      expect(longQuery.length).toBeGreaterThan(MAX_SEARCH_QUERY_CHARS);

      const q = measureSearchWork(() => quickOpenResults(rankable, longQuery));
      expect(q.value, `${chars} chars quick-open`).toEqual({ shown: [], suggested: false });
      expect(q.work.editDistanceCalls, `${chars} chars quick-open edits`).toBe(0);
      expect(q.work.termChecks, `${chars} chars quick-open termChecks`).toBe(0);

      const h = measureSearchWork(() => homeSearchResults(liveItems, { ...all, query: longQuery }));
      expect(h.value, `${chars} chars home`).toEqual({ matches: [], typo: false, suggestions: [] });
      expect(h.work.editDistanceCalls, `${chars} chars home edits`).toBe(0);
      expect(h.work.termChecks, `${chars} chars home termChecks`).toBe(0);
    }

    // Even under the character cap, queries with more than MAX_FUZZY_TERMS words skip fuzzy edit distance.
    const manyTerms = 'alpha beta gamma delta epsilon zeta eta theta';
    expect(manyTerms.length).toBeLessThanOrEqual(MAX_SEARCH_QUERY_CHARS);
    const qMany = measureSearchWork(() => quickOpenResults(rankable, manyTerms));
    expect(qMany.value).toEqual({ shown: [], suggested: false });
    expect(qMany.work.editDistanceCalls).toBe(0);
    const hMany = measureSearchWork(() => homeSearchResults(liveItems, { ...all, query: manyTerms }));
    expect(hMany.value).toEqual({ matches: [], typo: false, suggestions: [] });
    expect(hMany.work.editDistanceCalls).toBe(0);
  });

  it('labels suggestions for screen readers', () => {
    expect(suggestionLabel(['Scheduler-aware Cron Lab'])).toBe('No tools match. Did you mean Scheduler-aware Cron Lab?');
  });

  it('filters by status when set', () => {
    const withStatus = LIVE_TOOLS.map((t) => ({
      id: t.id,
      name: t.name,
      keywords: t.keywords ? t.keywords.join(' ') : '',
      search: searchText({ ...t, categoryLabel: CATEGORY_LABELS[t.category] }),
      category: t.category,
      roles: t.roles,
      status: t.status,
    }));
    const stableIdx = homeSearchResults(withStatus, { query: '', category: '', role: '', status: 'stable' }).matches;
    const betaIdx = homeSearchResults(withStatus, { query: '', category: '', role: '', status: 'beta' }).matches;
    expect(stableIdx.length).toBeGreaterThan(0);
    expect(betaIdx.length).toBeGreaterThan(0);
    expect(stableIdx.length + betaIdx.length).toBe(LIVE_TOOLS.length);
    expect(stableIdx.every((i) => LIVE_TOOLS[i]!.status === 'stable')).toBe(true);
    expect(betaIdx.every((i) => LIVE_TOOLS[i]!.status === 'beta')).toBe(true);
  });
});
