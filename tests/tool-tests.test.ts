import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { LIVE_TOOLS } from '../apps/site/src/lib/registry.ts';
import { testsForChanges, testsForTool } from '../scripts/tool-tests.mjs';

it('maps every registered tool to its page, unit tests, dedicated specs and shared checks', () => {
  for (const { id, slug } of LIVE_TOOLS) {
    const plan = testsForTool(id)!;
    expect(plan.ids).toEqual([id]);
    expect(plan.slugs).toEqual([slug]);
    expect(plan.env.DOK_REFLOW_SLUGS).toBe(slug);
    expect(testsForChanges(['apps/site/src/pages/tools/' + slug + '.astro'])).toEqual(plan);
    expect(plan.unit.length).toBeGreaterThan(0);
    expect(plan.dedicated.length).toBeGreaterThan(0);
    const grep = new RegExp(plan.playwrightArgs.at(-1)!);
    for (const file of [...plan.unit, ...plan.playwrightArgs.slice(0, -2)]) {
      expect(existsSync(file), file).toBe(true);
    }
    for (const file of [...plan.dedicated, 'catalog', 'category-hubs', 'home-hero', 'reflow']) {
      const spec = file.endsWith('.ts') ? file : 'tests/e2e/' + file + '.spec.ts';
      expect(plan.playwrightArgs).toContain(spec);
      expect(spec).toMatch(grep);
    }
    expect('chrome result-markup.spec.ts ' + slug + ' sample result').toMatch(grep);
  }
});

it('keeps irregular and multi-file suites, including their unit files', () => {
  expect(testsForTool('snf-01')!.dedicated).toEqual(['tests/e2e/snowflake.spec.ts']);
  expect(testsForTool('SQL-04')!.dedicated).toContain('tests/e2e/sql-04-tables.spec.ts');
  const viewer = testsForTool('DAT-03')!;
  expect(viewer.dedicated).toContain('tests/e2e/dat-03-scan-worker.spec.ts');
  expect(viewer.unit).toContain('packages/tools/DAT-03/scan.test.ts');
});

it('unions paths once, scopes parameterized tests and ignores unrelated paths', () => {
  const plan = testsForChanges([
    './packages/tools/DAT-02/logic.ts', 'packages/tools/DAT-02/ui.tsx',
    'apps/site/src/scripts/mount-cld-03.ts', 'apps\\site\\src\\styles\\cld-03.css',
    'tests/e2e/snowflake.spec.ts', 'README.md',
  ])!;
  expect(plan.ids).toEqual(['CLD-03', 'DAT-02', 'SNF-01']);
  expect(plan.env.DOK_REFLOW_SLUGS.split(',')).toEqual(plan.slugs);
  expect(plan.playwrightArgs.filter(file => file.endsWith('/catalog.spec.ts'))).toHaveLength(1);
  const grep = new RegExp(plan.playwrightArgs.at(-1)!);
  expect('chrome live-results.spec.ts CLD-03 live results').toMatch(grep);
  expect('chrome live-results.spec.ts DAT-21 live results').not.toMatch(grep);
  expect('chrome result-markup.spec.ts sql-studio sample result').not.toMatch(grep);
  expect(testsForChanges(['apps/site/src/scripts/mount-data-studio.ts'])!.ids).toHaveLength(6);
  expect(testsForChanges(['packages/core/src/live.ts', 'packages/tools/DAT-020/tool.ts'])).toBeNull();
  expect(testsForChanges([])).toBeNull();
  expect(() => testsForTool('../DAT-02')).toThrow(/Unknown tool/);
});
