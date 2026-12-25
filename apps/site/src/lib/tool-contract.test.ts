// Every place a tool must be registered, checked from its folder and from the registry, so a new
// or renamed tool can't miss one (DAT-04 once missed the root tsconfig.json list). Each failure
// names the tool and the file to change. CONTRIBUTING.md, "Adding a tool", has the steps.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { tools as sampleHarness } from '../../../../tests/e2e/harness/tool-samples.ts';
import { releaseNotes } from './release-notes.ts';
import { LIVE_TOOLS } from './registry.ts';

const root = new URL('../../../../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const json = (path: string) => JSON.parse(read(path)) as Record<string, unknown>;

const folders = readdirSync(new URL('packages/tools/', root), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
const workspaces = json('package.json').workspaces as string[];
const siteDependencies = json('apps/site/package.json').dependencies as Record<string, string>;
const readme = read('README.md');

// An ID is a category prefix and a two-digit number (AGENTS.md, Tool IDs). A tool in a category
// with no prefix yet adds one here.
const PREFIXES: Record<string, string> = {
  CLD: 'cloud',
  DAT: 'data',
  DBX: 'databricks',
  IDN: 'identity',
  NET: 'networking',
  OBS: 'observability',
  ORC: 'orchestration',
  SNF: 'snowflake',
  SQL: 'sql',
  SWE: 'software',
};

describe('tool contract', () => {
  it('registers every tool folder in LIVE_TOOLS, and nothing else', () => {
    const live = LIVE_TOOLS.map((tool) => tool.id);
    const unregistered = folders.filter((id) => !live.includes(id));
    const withoutFolder = live.filter((id) => !folders.includes(id));
    expect({ unregistered, withoutFolder }, 'apps/site/src/lib/registry.ts LIVE_TOOLS against packages/tools/*').toEqual({
      unregistered: [],
      withoutFolder: [],
    });
  });

  it('gives every tool a unique ID and slug', () => {
    const ids = LIVE_TOOLS.map((tool) => tool.id);
    const slugs = LIVE_TOOLS.map((tool) => tool.slug);
    expect(new Set(ids).size, 'duplicate tool ID').toBe(ids.length);
    expect(new Set(slugs).size, 'duplicate slug').toBe(slugs.length);
  });

  describe.each(LIVE_TOOLS.map((tool) => [tool.id, tool] as const))('%s', (id, tool) => {
    const pkg = `@dataopskit/tool-${id.toLowerCase()}`;

    it('has an ID made of its category prefix and two digits', () => {
      expect(id, 'ID format').toMatch(/^[A-Z]{3}-\d{2}$/);
      const prefix = id.slice(0, 3);
      expect(PREFIXES[prefix], `no category for prefix ${prefix}: add it to PREFIXES in this test`).toBeDefined();
      expect(tool.category, `${id} category`).toBe(PREFIXES[prefix]);
    });

    it('is an npm workspace that the site depends on', () => {
      expect(workspaces, 'package.json workspaces').toContain(`packages/tools/${id}`);
      expect(json(`packages/tools/${id}/package.json`).name, `packages/tools/${id}/package.json name`).toBe(pkg);
      expect(siteDependencies[pkg], `apps/site/package.json dependencies["${pkg}"]`).toBe('*');
    });

    it('has a page that renders it', () => {
      const page = `apps/site/src/pages/tools/${tool.slug}.astro`;
      expect(existsSync(new URL(page, root)), `${page} exists`).toBe(true);
      expect(read(page), `${page} imports ${pkg}`).toContain(`'${pkg}`);
    });

    it('has a guide and tests', () => {
      const files = readdirSync(new URL(`packages/tools/${id}/`, root));
      expect(files, `packages/tools/${id}/guide.md`).toContain('guide.md');
      expect(files.some((file) => file.endsWith('.test.ts')), `a *.test.ts in packages/tools/${id}/`).toBe(true);
    });

    it('has a sample result in the e2e harness', () => {
      expect(sampleHarness[tool.slug], `tests/e2e/harness/tool-samples.ts tools["${tool.slug}"]`).toBeDefined();
    });

    it('is listed in the README with its status', () => {
      const row = readme.split('\n').find((line) => line.startsWith(`| ${id} |`));
      expect(row, `README.md has a "| ${id} |" row`).toBeDefined();
      expect(row, 'README.md row links the page').toContain(`(https://dataopskit.com/tools/${tool.slug}/)`);
      expect(row?.trimEnd().endsWith(`| ${tool.status} |`), `README.md row ends with "| ${tool.status} |"`).toBe(true);
    });

    it('has a What’s new entry', () => {
      // The changelog doubles as the record of every ID ever shipped (IDs are never reused).
      expect(releaseNotes.some((note) => note.tools?.includes(id)), 'a What’s new entry in apps/site/src/content/ lists it in tools').toBe(true);
    });

    it('never puts input in shared links if it is an identity tool', () => {
      if (tool.category === 'identity') expect(tool.shareInput, `${id} shareInput`).toBe('never');
    });

    it('lists one to four live related tools, without duplicates or itself', () => {
      const liveIds = new Set(LIVE_TOOLS.map((t) => t.id));
      const rel = tool.related ?? [];
      expect(rel.length, `${id} related count`).toBeGreaterThanOrEqual(1);
      expect(rel.length, `${id} related count`).toBeLessThanOrEqual(4);
      expect(new Set(rel).size, `${id} duplicate related ID`).toBe(rel.length);
      expect(rel, `${id} related to itself`).not.toContain(id);
      for (const target of rel) {
        expect(liveIds.has(target), `${id} related target ${target} is live`).toBe(true);
      }
    });
  });
});
