// Search copy and structured data for the site's pages (#54). Pure functions, no DOM:
// the pages call them at build time, and seo.test.ts checks them.
//
// Titles use the words people search for. Backlog IDs (SQL-04, …) are internal and stay out of
// <title>; the page still shows them in the ID pill.

export const SITE_NAME = 'DataOpsKit';
export const SITE_URL = 'https://dataopskit.com';
export const TITLE_SEPARATOR = ' · ';

export const HOME_TITLE = 'DataOpsKit: local-first tools for data analysts and engineers';
export const HOME_DESCRIPTION =
  'Browser tools for data analysts and engineers: run SQL on CSV and Parquet files, test cron schedules, ' +
  'find idle Snowflake credits. Nothing is uploaded.';

/**
 * The search title of each live tool, without the site name. Keyed by backlog ID so a tool's
 * package needs no change. A tool missing here falls back to its name (seo.test.ts fails first).
 */
export const TOOL_TITLES: Readonly<Record<string, string>> = {
  'NET-01': 'IPv4 CIDR Calculator: subnet mask, host range and broadcast',
  'IDN-01': 'JWT Inspector: decode JWT header, claims and expiry',
  'ORC-03': 'UTC and Timezone Converter with DST offsets',
  'SNF-01': 'Snowflake Warehouse Idle Credits Calculator',
  'DAT-03': 'Parquet, CSV and JSON Viewer: schema, metadata and rows',
  'DAT-05': 'JSON Flattener: Convert Nested JSON and NDJSON to CSV',
  'DAT-04': 'CSV, JSON and Parquet Converter: Parquet to CSV, CSV to JSON',
  'CLD-03': 'AWS ARN Builder and Parser – check resource paths',
  'DAT-01': 'Column Profiler: find missing values in CSV, Parquet and JSON',
  'SQL-07': 'Schema to DDL: CREATE TABLE from CSV, Parquet or JSON',
  'SQL-04': 'Run SQL on CSV, Parquet and JSON files in your browser',
  'ORC-01': 'Cron Expression Lab for Unix, Quartz, Airflow and Snowflake',
  'DAT-02': 'JSON Formatter and Validator',
  'NET-02': 'IPv4 Address Classifier: private, CGNAT and reserved ranges',
  'ORC-04': 'Unix Epoch Converter: seconds to nanoseconds',
  'OBS-03': 'SLO and Error Budget Calculator with burn-rate alerts',
  'SWE-01': 'Base64 and URL Encoder / Decoder',
  'DAT-12': 'Data Quality Rule Generator for dbt, Soda and Great Expectations',
  'ORC-02': 'Airflow logical_date and Data Interval Explainer',
  'NET-03': 'CIDR Overlap Checker and VPC Subnet Planner for IPv4 and IPv6',
  'SQL-12': 'Date Format Converter: Snowflake, Spark, Python, BigQuery, Java',
  'ORC-14': 'Incremental Load Simulator: updated_at cursor and lookback',
  'ORC-11': 'dbt Manifest Viewer and Analyzer: failures, slow models, lineage',
  'DAT-07': 'Data Diff: compare two CSV, Parquet or JSON files by key',
  'SQL-13': 'Data Type Mapper: Snowflake, Databricks, BigQuery, Postgres',
  'DBX-07': 'Delta Lake Log Explorer: _delta_log history, schema and small files',
  'DAT-19': 'CSV Validator and Load Doctor: encoding, delimiter, ragged rows',
  'DAT-23': 'File Manifest Checker: find missing partitions and files',
  'DAT-24': 'SCD Type 2 Debugger: find gaps and overlapping versions',
  'DAT-18': 'Join Checker: find duplicate keys and row counts before you join',
  'DAT-20': 'Paste to Table – terminal and web tables to CSV or SQL',
  'DAT-21': 'Compare Two Lists: set diff, near-matches and SQL IN clause',
  'DAT-22': 'Duplicate Finder: find repeated keys in CSV, Parquet or JSON',
  'SWE-04': 'SHA-256 Hash, UUID v7 and ULID Generator and Decoder',
  'SQL-24': 'dim_date & 4-5-4 Fiscal Calendar Generator: CSV and SQL',
  'SWE-03': 'Text, JSON and YAML Diff – compare configs by key',
  'SWE-07': 'YAML, JSON & TOML Converter: validate and convert locally',
  'SWE-08': 'API Pagination Inspector: cursors, repeated pages, duplicate IDs',
};

/** The part of a tool definition this module reads. */
export interface ToolSeoSource {
  id: string;
  slug: string;
  name: string;
  summary: string;
}

const PRIVACY_SENTENCE = 'Runs in your browser; nothing is uploaded.';
/** Search engines show about this many characters of a description. */
export const DESCRIPTION_MAX = 170;

export function pageTitle(title: string): string {
  return `${title}${TITLE_SEPARATOR}${SITE_NAME}`;
}

export function toolTitle(tool: ToolSeoSource): string {
  return pageTitle(TOOL_TITLES[tool.id] ?? tool.name);
}

/** The tool's summary, plus the privacy sentence when it fits and the summary doesn't say so already. */
export function toolDescription(tool: ToolSeoSource): string {
  const summary = tool.summary.trim();
  if (/browser|locally|uploading/i.test(summary)) return summary;
  const withPrivacy = `${summary} ${PRIVACY_SENTENCE}`;
  return withPrivacy.length <= DESCRIPTION_MAX ? withPrivacy : summary;
}

export function toolUrl(tool: Pick<ToolSeoSource, 'slug'>): string {
  return `${SITE_URL}/tools/${tool.slug}/`;
}

// ---------------------------------------------------------------------------------------------
// FAQ: read from a tool's guide.md, so the structured data says exactly what the page shows.

export interface FaqEntry {
  question: string;
  answer: string;
}

/** Markdown inline syntax to plain text: links keep their text, emphasis and code marks go. */
export function markdownToText(md: string): string {
  return md
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*(?!\s)([^*]+?)\*(?!\w)/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The question-and-answer pairs under a guide's "## FAQ" heading. A pair is a paragraph that
 * starts with a bold question ending in "?", followed by its answer on the same line or the next.
 * Other paragraphs (for example "**Related tools:** …") are skipped.
 */
export function extractFaq(guideMarkdown: string): FaqEntry[] {
  const lines = guideMarkdown.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((l) => /^##\s+FAQ\s*$/i.test(l));
  if (start === -1) return [];
  const end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l));
  const section = lines.slice(start + 1, end === -1 ? undefined : end).join('\n');

  const entries: FaqEntry[] = [];
  for (const paragraph of section.split(/\n\s*\n/)) {
    const m = /^\s*\*\*(.+?\?)\*\*\s*([\s\S]*)$/.exec(paragraph);
    if (!m) continue;
    const question = markdownToText(m[1]!);
    const answer = markdownToText(m[2]!);
    if (question && answer) entries.push({ question, answer });
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------
// JSON-LD (schema.org). No ratings, offers or prices: none would be true.

type JsonLd = Record<string, unknown>;

const WEBSITE_ID = `${SITE_URL}/#website`;

export function websiteJsonLd(): JsonLd {
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    '@id': WEBSITE_ID,
    name: SITE_NAME,
    url: `${SITE_URL}/`,
    description: HOME_DESCRIPTION,
    inLanguage: 'en',
  };
}

/** The About page: an AboutPage whose subject is the site, created by the owner. */
export function aboutJsonLd(owner: { name: string; links: readonly string[] }): JsonLd {
  const person: JsonLd = { '@type': 'Person', name: owner.name };
  if (owner.links.length > 0) person.sameAs = [...owner.links];
  return {
    '@context': 'https://schema.org',
    '@type': 'AboutPage',
    '@id': `${SITE_URL}/about/#page`,
    url: `${SITE_URL}/about/`,
    name: 'About DataOpsKit',
    isPartOf: { '@id': WEBSITE_ID },
    about: { '@id': WEBSITE_ID },
    author: person,
  };
}

/** A tool's category hub, for the breadcrumb between Home and the tool (#117). */
export interface CategoryCrumb {
  name: string;
  /** Site-relative path, such as /categories/networking/. */
  path: string;
}

function breadcrumbList(crumbs: ReadonlyArray<{ name: string; item: string }>): JsonLd {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: crumbs.map((c, i) => ({ '@type': 'ListItem', position: i + 1, name: c.name, item: c.item })),
  };
}

export function toolJsonLd(tool: ToolSeoSource, faq: readonly FaqEntry[] = [], category?: CategoryCrumb): JsonLd {
  const url = toolUrl(tool);
  const graph: JsonLd[] = [
    {
      '@type': 'WebApplication',
      '@id': `${url}#app`,
      name: tool.name,
      description: tool.summary,
      url,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Any',
      browserRequirements: 'Requires a modern web browser with JavaScript enabled.',
      isAccessibleForFree: true,
      isPartOf: { '@id': WEBSITE_ID },
    },
    breadcrumbList([
      { name: 'Home', item: `${SITE_URL}/` },
      ...(category ? [{ name: category.name, item: `${SITE_URL}${category.path}` }] : []),
      { name: tool.name, item: url },
    ]),
  ];
  if (faq.length > 0) {
    graph.push({
      '@type': 'FAQPage',
      '@id': `${url}#faq`,
      mainEntity: faq.map((f) => ({
        '@type': 'Question',
        name: f.question,
        acceptedAnswer: { '@type': 'Answer', text: f.answer },
      })),
    });
  }
  return { '@context': 'https://schema.org', '@graph': graph };
}

/**
 * A category hub (#117): a CollectionPage whose main entity lists the category's live tools, and
 * a Home → category breadcrumb.
 */
export function categoryJsonLd(hub: {
  name: string;
  path: string;
  heading: string;
  description: string;
  tools: readonly ToolSeoSource[];
}): JsonLd {
  const url = `${SITE_URL}${hub.path}`;
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'CollectionPage',
        '@id': `${url}#page`,
        url,
        name: hub.heading,
        description: hub.description,
        inLanguage: 'en',
        isPartOf: { '@id': WEBSITE_ID },
        mainEntity: {
          '@type': 'ItemList',
          numberOfItems: hub.tools.length,
          itemListElement: hub.tools.map((tool, i) => ({
            '@type': 'ListItem',
            position: i + 1,
            name: tool.name,
            url: toolUrl(tool),
          })),
        },
      },
      breadcrumbList([
        { name: 'Home', item: `${SITE_URL}/` },
        { name: hub.name, item: url },
      ]),
    ],
  };
}

/**
 * JSON for a <script type="application/ld+json"> element. Escapes "<", ">" and "&" (and the two
 * JavaScript line separators), so no text can close the element or read as markup.
 */
export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// ---------------------------------------------------------------------------------------------
// Home page: the flagship tools, first in the catalog, each with a screenshot rendered by
// scripts/render-home-screens.mjs.

export const SCREEN_WIDTH = 1000;
export const SCREEN_HEIGHT = 625;

export interface FeaturedTool {
  /** Backlog ID of the tool the card opens. */
  id: string;
  /** Shown on the card in place of the tool's summary. */
  pitch: string;
  /** public/screens/<screen>-light.webp and -dark.webp */
  screen: string;
  alt: string;
}

export const FEATURED: readonly FeaturedTool[] = [
  {
    id: 'SQL-04',
    pitch:
      'Data Studio: open a CSV, Parquet or JSON file once, then preview, profile, model and query it with DuckDB SQL.',
    screen: 'data-studio',
    alt: 'SQL Studio running a GROUP BY query on a sample orders file, with the result drawn as a bar chart of revenue by region.',
  },
  {
    id: 'SNF-01',
    pitch:
      'Paste your warehouse metering export and see the compute credits no query used, by warehouse and by day.',
    screen: 'snowflake-idle-credits',
    alt: 'Snowflake Warehouse Idle Credits showing 428.5 idle credits, 38.33% idle share, the estimated idle cost and a daily trend chart for a sample export.',
  },
  {
    id: 'ORC-01',
    pitch:
      'Read a cron expression the way Unix cron, Quartz, Airflow or Snowflake does, with the next runs in UTC and local time.',
    screen: 'cron-lab',
    alt: 'Scheduler-aware Cron Lab showing a week of runs per hour for 30 1 * * MON-FRI, with the next matches in UTC and New York time.',
  },
];
