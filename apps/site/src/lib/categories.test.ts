import { describe, expect, it } from 'vitest';
import { CATEGORY_COPY, CATEGORY_SLUG, categoryHubs, categoryPath, type CategoryKey } from './categories.ts';
import { CATEGORY_LABELS, LIVE_TOOLS } from './registry.ts';
import { DESCRIPTION_MAX, HOME_DESCRIPTION, HOME_TITLE, pageTitle, toolDescription, toolTitle } from './seo.ts';

// #117: category hubs at /categories/<category>/, only for categories with a live tool (D-006).

const hubs = categoryHubs(LIVE_TOOLS);

describe('category hubs from the live registry', () => {
  it('gives a hub to exactly the categories that have a live tool, in registry order', () => {
    const live = [...new Set(LIVE_TOOLS.map((t) => t.category))];
    expect(hubs.map((h) => h.key)).toEqual(live);
    for (const key of Object.keys(CATEGORY_LABELS)) {
      const hasTool = LIVE_TOOLS.some((t) => t.category === key);
      expect(hubs.some((h) => h.key === key), key).toBe(hasTool);
    }
    for (const hub of hubs) expect(hub.tools.length, hub.key).toBeGreaterThan(0);
  });

  it('lists every live tool on exactly one hub: its own category', () => {
    const listed = hubs.flatMap((h) => h.tools.map((t) => t.id));
    expect([...listed].sort()).toEqual(LIVE_TOOLS.map((t) => t.id).sort());
    expect(new Set(listed).size).toBe(listed.length);
    for (const hub of hubs) for (const tool of hub.tools) expect(tool.category).toBe(hub.key);
  });

  it('keeps registry order within a hub', () => {
    for (const hub of hubs) {
      const order = hub.tools.map((t) => LIVE_TOOLS.indexOf(t));
      expect(order).toEqual([...order].sort((a, b) => a - b));
    }
  });

  it('uses the category key as a readable, stable slug', () => {
    for (const key of Object.keys(CATEGORY_LABELS)) expect(key).toMatch(CATEGORY_SLUG);
    for (const hub of hubs) {
      expect(hub.path).toBe(`/categories/${hub.key}/`);
      expect(hub.label).toBe(CATEGORY_LABELS[hub.key]);
    }
    expect(new Set(hubs.map((h) => h.path)).size).toBe(hubs.length);
    expect(() => categoryPath('../etc')).toThrow();
    expect(() => categoryPath('Data Files')).toThrow();
  });

  it('builds no hub, not even an empty one, for categories without tools', () => {
    expect(categoryHubs([])).toEqual([]);
    const only = categoryHubs([{ id: 'X-01', category: 'networking' }]);
    expect(only.map((h) => h.key)).toEqual(['networking']);
  });

  it('fails the build for a live category with no label or no copy', () => {
    expect(() => categoryHubs([{ id: 'X-01', category: 'no-such-category' }])).toThrow(/CATEGORY_LABELS/);
    const missing = (Object.keys(CATEGORY_LABELS) as CategoryKey[]).find((k) => !CATEGORY_COPY[k]);
    if (missing) expect(() => categoryHubs([{ id: 'X-01', category: missing }])).toThrow(/CATEGORY_COPY/);
  });
});

describe('category hub search copy', () => {
  it('has a unique title and description for every hub, distinct from the home page and tool pages', () => {
    const titles = [HOME_TITLE, ...LIVE_TOOLS.map(toolTitle), ...hubs.map((h) => pageTitle(h.copy.title))];
    const descriptions = [HOME_DESCRIPTION, ...LIVE_TOOLS.map(toolDescription), ...hubs.map((h) => h.copy.description)];
    expect(new Set(titles).size).toBe(titles.length);
    expect(new Set(descriptions).size).toBe(descriptions.length);
  });

  it('keeps titles and descriptions within search-result lengths and free of backlog IDs', () => {
    for (const hub of hubs) {
      const { title, description, heading, intro } = hub.copy;
      expect(pageTitle(title).length, hub.key).toBeLessThanOrEqual(85);
      expect(description.length, hub.key).toBeGreaterThan(50);
      expect(description.length, hub.key).toBeLessThanOrEqual(DESCRIPTION_MAX);
      expect(heading.length, hub.key).toBeGreaterThan(0);
      expect(intro.length, hub.key).toBeGreaterThan(50);
      for (const text of [title, description, heading, intro]) expect(text).not.toMatch(/\b[A-Z]{3}-\d{2}\b/);
    }
  });
});
