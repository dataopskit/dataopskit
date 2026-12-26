import { describe, expect, it } from 'vitest';
import { buildQuickOpenCatalog, catalogFile, liveCatalogFile } from './quick-open-catalog.ts';
import { pasteCatalog } from './paste-offers.ts';
import { CATEGORY_LABELS, LIVE_TOOLS } from './registry.ts';
import { keywordText, searchText } from './tool-filter.ts';

describe('Quick-Open catalog file', () => {
  const live = liveCatalogFile();
  const catalog = JSON.parse(live.body) as ReturnType<typeof buildQuickOpenCatalog>;

  it('lists every live tool, in registry order, with its search text and keywords', () => {
    expect(catalog.tools.map((t) => t.id)).toEqual(LIVE_TOOLS.map((t) => t.id));
    for (const [i, tool] of LIVE_TOOLS.entries()) {
      const categoryLabel = CATEGORY_LABELS[tool.category];
      expect(catalog.tools[i]).toEqual({
        id: tool.id,
        name: tool.name,
        slug: tool.slug,
        category: categoryLabel,
        search: searchText({ ...tool, categoryLabel }),
        keywords: keywordText(tool.keywords),
      });
    }
  });

  it('carries the paste catalog the layout used to carry', () => {
    expect(catalog.paste).toEqual(pasteCatalog(LIVE_TOOLS));
  });

  it('is named after its content under /_astro/, so it can be cached for a year', () => {
    expect(live.path).toMatch(/^\/_astro\/quick-open\.[0-9a-f]{12}\.json$/);
    expect(liveCatalogFile()).toBe(live);
    expect(catalogFile(catalog).path).toBe(live.path);
    const changed = { ...catalog, tools: catalog.tools.slice(1) };
    expect(catalogFile(changed).path).not.toBe(live.path);
  });

  it('holds names, addresses and search text only', () => {
    const keys = new Set(catalog.tools.flatMap((t) => Object.keys(t)));
    expect([...keys].sort()).toEqual(['category', 'id', 'keywords', 'name', 'search', 'slug']);
    for (const tool of catalog.tools) expect(tool.slug).toMatch(/^[a-z0-9-]+$/);
  });
});
