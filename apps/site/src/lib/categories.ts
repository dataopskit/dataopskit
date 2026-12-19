// Category hub pages at /categories/<category>/ (#117). Pure functions, no DOM: the
// pages call them at build time, and categories.test.ts checks them.
//
// A hub exists only for a category with at least one live tool (D-006): never an empty or
// planned-only page. The slug is the category key itself (sql, data, networking, …), which is
// already lower-case, stable and used by the home page's category chips.

import { CATEGORY_LABELS } from './registry.ts';
import { uniqueInOrder } from './tool-filter.ts';

export type CategoryKey = keyof typeof CATEGORY_LABELS;

/** Readable URL slug: lower-case letters, digits and single hyphens. */
export const CATEGORY_SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export interface CategoryCopy {
  /** Search title, without the site name. */
  title: string;
  /** Meta description: at most DESCRIPTION_MAX characters (lib/seo.ts). */
  description: string;
  /** The hub's H1. */
  heading: string;
  /** One short paragraph under the H1. */
  intro: string;
}

/**
 * Search copy for each category hub. A category needs an entry here before its first tool goes
 * live (categories.test.ts fails first). Entries for categories with no live tool are never
 * published, so only write one when its first tool ships.
 */
export const CATEGORY_COPY: Readonly<Partial<Record<CategoryKey, CategoryCopy>>> = {
  cloud: {
    title: 'Cloud and FinOps tools for AWS resource identifiers',
    description: 'Parse an AWS ARN or build one from its parts. Inspect account IDs, partitions and resource paths locally without signing in to AWS.',
    heading: 'Cloud and FinOps tools',
    intro: 'Check the resource identifiers in a policy or deployment file before using them. These tools work in the browser without connecting to your cloud accounts.',
  },
  data: {
    title: 'Data file tools: view, profile, diff and test CSV, Parquet and JSON',
    description:
      'Browser tools for data files: open CSV, Parquet and JSON, profile columns, compare two files by key, ' +
      'draft data quality tests and format JSON. Nothing is uploaded.',
    heading: 'Data and file tools',
    intro:
      'Open a CSV, Parquet or JSON file to see its schema and rows, profile its columns, or turn the profile ' +
      'into draft dbt, Soda or Great Expectations tests. Compare two versions of a dataset by key to find added, ' +
      'removed and changed rows. Files are read in this tab with DuckDB compiled to ' +
      'WebAssembly and are never uploaded. To query a file with SQL or generate its DDL, see the SQL tools.',
  },
  sql: {
    title: 'SQL tools: query files, generate DDL, map types, translate date formats',
    description:
      'SQL tools for data engineers: query CSV, Parquet and JSON with DuckDB, draft CREATE TABLE DDL, map data ' +
      'types and translate date formats. Nothing is uploaded.',
    heading: 'SQL and database tools',
    intro:
      'Run read-only SQL on a local CSV, Parquet or JSON file, turn its schema into CREATE TABLE statements ' +
      'for Snowflake, Databricks, Teradata or PostgreSQL, map column types between six warehouses with their ' +
      'precision and time zone pitfalls, and translate date and timestamp format strings between platforms. Queries run in this tab with DuckDB compiled to WebAssembly.',
  },
  snowflake: {
    title: 'Snowflake tools: find idle warehouse credits from a metering export',
    description:
      'Snowflake tools that read your own exports: see the warehouse credits no query used, by warehouse and ' +
      'by day. No connection to your account; nothing is uploaded.',
    heading: 'Snowflake tools',
    intro:
      'Tools that read exports you run in your own Snowflake account. They never connect to Snowflake: ' +
      'paste or open the export and the report is computed in this tab.',
  },
  databricks: {
    title: 'Databricks and Delta Lake tools: explore a _delta_log offline',
    description:
      'Delta Lake tools for files you open: replay a _delta_log to see commits, schema changes and small ' +
      'files. No workspace connection; nothing is uploaded.',
    heading: 'Databricks and Delta Lake tools',
    intro:
      'Tools for Delta tables that read the files you open, with no connection to a workspace or storage ' +
      'account. Replay the commit files of a _delta_log to see the commit history, schema evolution, protocol ' +
      'upgrades and how many small files the table holds.',
  },
  orchestration: {
    title: 'Orchestration tools: cron, Airflow dates, dbt artifacts and time zones',
    description:
      'Test cron expressions the way your scheduler reads them, explain Airflow logical dates, analyze dbt ' +
      'artifacts, and convert epochs and time zones. Runs in your browser.',
    heading: 'Orchestration and time tools',
    intro:
      'Schedules, runs and timestamps cause many pipeline bugs. These tools read a cron expression the way ' +
      'Unix cron, Quartz, Airflow or Snowflake does, explain Airflow data intervals, find the failures, slow ' +
      'models and untested models in dbt artifacts, and convert epochs and time zones, with daylight saving shown.',
  },
  networking: {
    title: 'Networking tools: CIDR calculator, IP classifier and subnet planner',
    description:
      'IPv4 and IPv6 networking tools: calculate CIDR ranges, classify private and reserved addresses, and ' +
      'check VPC subnets for overlaps. Nothing is uploaded.',
    heading: 'Networking tools',
    intro:
      'Subnet math for platform and data engineers: CIDR ranges and host counts, private, CGNAT and reserved ' +
      'address ranges, and overlap checks when planning VPC subnets.',
  },
  identity: {
    title: 'Identity and security tools: decode and inspect JWTs locally',
    description:
      'Identity and security tools that keep secrets on your machine: decode a JWT header and claims and ' +
      'check its expiry without sending the token anywhere.',
    heading: 'Identity and security tools',
    intro:
      'Tokens and credentials should never be pasted into a website that uploads them. These tools decode ' +
      'them in this tab, and never put your input in a shared link.',
  },
  observability: {
    title: 'Observability tools: SLO and error budget calculator',
    description:
      'Observability tools for reliability work: turn an SLO target into time and event error budgets, burn ' +
      'projections and multi-window alert references. Runs in your browser.',
    heading: 'Observability tools',
    intro:
      'Reliability arithmetic for on-call and platform teams: from an SLO target, the error budget in time ' +
      'and in events, how fast a given burn rate spends it, and multi-window burn-rate alert references.',
  },
  software: {
    title: 'Software and API tools: Base64 and URL encoding and decoding',
    description:
      'Developer tools for APIs and configuration: encode and decode Base64, Base64URL and URL-encoded text ' +
      'locally, without pasting it into a remote service.',
    heading: 'Software and API tools',
    intro:
      'Everyday encoding for APIs, headers and configuration files. Encoded values often hold credentials, ' +
      'so they are decoded in this tab and never put in a shared link.',
  },
};

/** The part of a tool definition this module reads. */
export interface CategorizedTool {
  id: string;
  category: string;
}

export interface CategoryHub<T extends CategorizedTool> {
  key: CategoryKey;
  label: string;
  path: string;
  copy: CategoryCopy;
  tools: T[];
}

export function categoryPath(category: string): string {
  if (!CATEGORY_SLUG.test(category)) throw new Error(`Category "${category}" is not a valid URL slug.`);
  return `/categories/${category}/`;
}

export function categoryLabel(category: string): string {
  return CATEGORY_LABELS[category as CategoryKey] ?? category;
}

/**
 * One hub per category that has at least one tool, in the order categories first appear in the
 * registry (the home page's chip order). Each tool appears on exactly one hub: its own category's.
 * Throws when a live category has no label or no copy, so the build fails instead of shipping a
 * thin page.
 */
export function categoryHubs<T extends CategorizedTool>(tools: readonly T[]): CategoryHub<T>[] {
  return uniqueInOrder(tools.map((t) => t.category)).map((key) => {
    if (!(key in CATEGORY_LABELS)) throw new Error(`Category "${key}" has no label in CATEGORY_LABELS.`);
    const copy = CATEGORY_COPY[key as CategoryKey];
    if (!copy) throw new Error(`Category "${key}" has no entry in CATEGORY_COPY (lib/categories.ts).`);
    return {
      key: key as CategoryKey,
      label: categoryLabel(key),
      path: categoryPath(key),
      copy,
      tools: tools.filter((t) => t.category === key),
    };
  });
}
