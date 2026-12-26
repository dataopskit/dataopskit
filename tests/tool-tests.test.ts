import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { LIVE_TOOLS } from '../apps/site/src/lib/registry.ts';
import { MAX_OWN_SPECS, testsForChanges, testsForTool } from '../scripts/tool-tests.mjs';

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
  expect(plan.ids).toEqual(['CLD-03', 'DAT-02', 'DAT-05', 'IDN-01', 'SNF-01']); // DAT-05 and IDN-01 read with DAT-02.
  expect(plan.env.DOK_REFLOW_SLUGS.split(',')).toEqual(plan.slugs);
  expect(plan.playwrightArgs.filter(file => file.endsWith('/catalog.spec.ts'))).toHaveLength(1);
  const grep = new RegExp(plan.playwrightArgs.at(-1)!);
  expect('chrome live-results.spec.ts CLD-03 live results').toMatch(grep);
  expect('chrome live-results.spec.ts DAT-21 live results').not.toMatch(grep);
  expect('chrome result-markup.spec.ts sql-studio sample result').not.toMatch(grep);
  expect('chrome result-cue.spec.ts result cue at 320 px aws-arn-builder says').toMatch(grep);
  expect('chrome result-cue.spec.ts result cue at 320 px sql-studio says').not.toMatch(grep);
  expect(testsForChanges(['apps/site/src/scripts/mount-data-studio.ts'])!.ids).toHaveLength(6);
  expect(testsForChanges(['packages/core/src/live.ts', 'packages/tools/DAT-020/tool.ts'])).toBeNull();
  expect(testsForChanges([])).toBeNull();
  expect(() => testsForTool('../DAT-02')).toThrow(/Unknown tool/);
});

it('selects the tools that import a changed tool, following whole chains', () => {
  const ids = (...paths: string[]) => testsForChanges(paths)!.ids;
  const studioAndFileTools = ['DAT-01', 'DAT-03', 'DAT-04', 'DAT-07', 'DAT-12', 'DAT-18', 'DAT-22', 'DAT-24', 'SQL-04', 'SQL-07'];
  expect(ids('packages/tools/DAT-03/logic.ts')).toEqual(studioAndFileTools);
  expect(ids('packages/tools/DAT-03/fixtures/orders.csv')).toEqual(studioAndFileTools);
  expect(ids('packages/tools/DAT-07/keys.ts')).toEqual(['DAT-07', 'DAT-18']);
  expect(ids('packages/tools/NET-01/ranges.ts')).toEqual(['NET-01', 'NET-02', 'NET-03']);
  // Its guide, unit tests, page and browser tests can't affect them.
  expect(ids('packages/tools/DAT-03/guide.md', 'packages/tools/DAT-03/limits.test.ts', 'tests/e2e/dat-03.spec.ts')).toEqual(['DAT-03']);
});

it('drops the tools\' own specs, not their shared checks, when a change reaches many tools', () => {
  // DAT-03 reaches the most tools. Raise the limit on purpose if one more tool imports it.
  const widest = testsForChanges(['packages/tools/DAT-03/logic.ts'])!;
  expect(widest.ids.length).toBeLessThanOrEqual(MAX_OWN_SPECS);
  expect(widest.dedicated).toContain('tests/e2e/dat-18.spec.ts');

  const all = testsForChanges(LIVE_TOOLS.map(({ id }) => 'packages/tools/' + id + '/tool.ts'))!;
  expect(all.ids).toHaveLength(LIVE_TOOLS.length);
  expect(all.dedicated).toEqual([]);
  expect(all.playwrightArgs).not.toContain('tests/e2e/dat-18.spec.ts');
  expect(all.env.DOK_REFLOW_SLUGS.split(',')).toHaveLength(LIVE_TOOLS.length);
  const grep = new RegExp(all.playwrightArgs.at(-1)!);
  expect('chrome result-markup.spec.ts join-checker sample result').toMatch(grep);
  expect('chrome reflow.spec.ts 320 px reflow (dark)').toMatch(grep);
});

it('has every tool-to-tool import declared in package.json, which the selection reads', () => {
  for (const { id } of LIVE_TOOLS) {
    const dir = 'packages/tools/' + id + '/';
    const imported = new Set<string>();
    for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(file) || /\.test\.ts$/.test(file) || file.includes('node_modules')) continue;
      for (const [name] of readFileSync(dir + file, 'utf8').matchAll(/@dataopskit\/tool-[a-z]+-\d+/g)) imported.add(name);
    }
    imported.delete('@dataopskit/tool-' + id.toLowerCase());
    const declared = Object.keys(JSON.parse(readFileSync(dir + 'package.json', 'utf8')).dependencies ?? {});
    expect(declared, id).toEqual(expect.arrayContaining([...imported]));
  }
});
