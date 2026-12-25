/**
 * The Quick-Open list as one same-origin JSON file, built from the registry at build time and
 * loaded on first use (scripts/quick-open.ts), so pages no longer carry it in their HTML.
 *
 * The file is served at /_astro/quick-open.<hash>.json (pages/[assets]/[catalog].json.ts): the
 * hash is of its content, so the address is fixed for a build, the /_astro/ cache rule keeps it
 * for a year, the offline copy lists it like every other built file, and its service worker serves
 * it from the saved copy first. Pages learn the address from a data attribute; nothing in it ever
 * comes from input. It holds tool names, addresses and search text only.
 */
import { createHash } from 'node:crypto';
import type { ToolDef } from '@dataopskit/core';
import { CATEGORY_LABELS, LIVE_TOOLS } from './registry.ts';
import { pasteCatalog, type PasteTool } from './paste-offers.ts';
import { keywordText, searchText } from './tool-filter.ts';

/** One option of the Quick-Open list. */
export interface QuickOpenEntry {
  id: string;
  name: string;
  slug: string;
  /** The category label shown on the option. */
  category: string;
  /** searchText(): ID, name, category, summary and keywords, lower-cased. */
  search: string;
  /** keywordText(): the keywords alone, which rank above a summary match. */
  keywords: string;
}

export interface QuickOpenCatalog {
  tools: QuickOpenEntry[];
  /** The tools a snippet pasted into Quick-Open can open (#7). */
  paste: PasteTool[];
}

type CatalogTool = ToolDef<unknown, unknown, unknown> & { category: keyof typeof CATEGORY_LABELS };

export function buildQuickOpenCatalog(tools: readonly CatalogTool[]): QuickOpenCatalog {
  return {
    tools: tools.map((tool) => {
      const categoryLabel = CATEGORY_LABELS[tool.category];
      return {
        id: tool.id,
        name: tool.name,
        slug: tool.slug,
        category: categoryLabel,
        search: searchText({ ...tool, categoryLabel }),
        keywords: keywordText(tool.keywords),
      };
    }),
    paste: pasteCatalog(tools),
  };
}

export interface CatalogFile {
  /** The address pages fetch, under /_astro/. */
  path: string;
  body: string;
}

/** The file for a catalog: its JSON and an address named after the first 12 hex digits of its SHA-256. */
export function catalogFile(catalog: QuickOpenCatalog): CatalogFile {
  const body = JSON.stringify(catalog);
  const hash = createHash('sha256').update(body).digest('hex').slice(0, 12);
  return { path: `/_astro/quick-open.${hash}.json`, body };
}

let live: CatalogFile | undefined;

/** The live registry's file, built once per build and shared by the layout and the endpoint. */
export function liveCatalogFile(): CatalogFile {
  live ??= catalogFile(buildQuickOpenCatalog(LIVE_TOOLS as readonly CatalogTool[]));
  return live;
}
