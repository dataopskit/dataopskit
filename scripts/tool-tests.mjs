// Shared by verify:tool and changed-tool CI. No build or Astro/Vite loader needed.
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const list = (dir) => readdirSync(new URL(dir, root)).sort();
const specs = list('tests/e2e/').filter(name => name.endsWith('.spec.ts'));
const studio = ['DAT-01', 'DAT-03', 'DAT-04', 'DAT-12', 'SQL-04', 'SQL-07'];
const studioPaths = ['apps/site/src/scripts/mount-data-studio.ts', 'apps/site/src/lib/data-studio.ts', 'apps/site/src/styles/data-studio.css'];
const registration = ['catalog', 'category-hubs', 'home-hero'];
const unique = values => [...new Set(values)].sort();

const read = (path) => existsSync(new URL(path, root)) ? readFileSync(new URL(path, root), 'utf8') : '';

// Never throws: a half-built folder must not break the other tools. plan() reports what's missing.
function describeTool(id) {
  const dir = 'packages/tools/' + id + '/';
  // The contract test checks these literal slugs against the actual Vite registry.
  const slug = read(dir + 'tool.ts').match(/^\s*slug:\s*['"]([a-z0-9-]+)['"]/m)?.[1];
  const key = id.toLowerCase();
  const prefix = id === 'SNF-01' ? 'snowflake' : key;
  const dedicated = specs.filter(name => name === prefix + '.spec.ts' || name.startsWith(prefix + '-'))
    .map(name => 'tests/e2e/' + name);
  const unit = list(dir).filter(name => name.endsWith('.test.ts')).map(name => dir + name);
  // Tools whose code this one imports, such as DAT-03's file import. The mapping tests check that
  // package.json lists every one, since npm workspaces resolve an undeclared import too.
  const uses = Object.keys(JSON.parse(read(dir + 'package.json') || '{}').dependencies ?? {})
    .flatMap(name => name.match(/^@dataopskit\/tool-([a-z]+-\d+)$/)?.[1].toUpperCase() ?? []);
  const paths = [
    'apps/site/src/pages/tools/' + slug + '.astro',
    'apps/site/src/scripts/mount-' + key + '.ts',
    'apps/site/src/styles/' + key + '.css',
    ...dedicated,
    ...(studio.includes(id) ? studioPaths : []),
  ];
  return { id, slug, dir, unit, dedicated, uses, paths };
}

const catalog = list('packages/tools/').filter(name => /^[A-Z]+-\d+$/.test(name)).map(describeTool);

function plan(tools, ownSpecs = true) {
  if (!tools.length) return null;
  for (const { id, slug, unit, dedicated } of tools) {
    if (!slug) throw Error('Cannot read a literal slug from packages/tools/' + id + '/tool.ts');
    if (!unit.length || !dedicated.length) throw Error('Missing unit or browser tests for ' + id + ' (scripts/tool-tests.mjs)');
  }
  const ids = tools.map(t => t.id);
  const slugs = tools.map(t => t.slug);
  const unit = unique(tools.flatMap(t => t.unit));
  const dedicated = ownSpecs ? unique(tools.flatMap(t => t.dedicated)) : [];
  const shared = [...registration, 'reflow'];
  if (ids.some(id => studio.includes(id))) shared.push('data-studio-gate');
  const whole = [...dedicated, ...shared.map(name => 'tests/e2e/' + name + '.spec.ts')];
  // Playwright greps the full title (including file). Run whole specs above, but
  // only matching slug/ID titles in the four parameterized suites. Live coverage
  // comes directly from live-results.spec.ts, without a second list of live IDs.
  const files = [...whole, 'tests/e2e/result-markup.spec.ts', 'tests/e2e/live-results.spec.ts', 'tests/e2e/result-cue.spec.ts', 'tests/e2e/share-consent.spec.ts'];
  const grep = whole.map(file => file.split('/').pop().replaceAll('.', '\\.')).join('|')
    + '| (?:' + [...ids, ...slugs].join('|') + ') ';
  return { ids, slugs, unit, dedicated, playwrightArgs: [...files, '--grep', grep],
    env: { DOK_REFLOW_SLUGS: slugs.join(',') } };
}

export function testsForTool(id) {
  const tool = catalog.find(t => t.id === id.trim().toUpperCase());
  if (!tool) throw Error('Unknown tool "' + id + '". Choose one of: ' + catalog.map(t => t.id).join(', '));
  return plan([tool]);
}

// Prose and unit tests can't change how another tool behaves. Fixtures count: some browser tests
// open another tool's files.
const reachesDependents = path => !/\.(md|test\.ts)$/.test(path);

// Above this many tools, a pull request runs only the shared checks for each of them, and the tools'
// own specs wait for the nightly run. A change to DAT-03's code reaches 10 tools and adds roughly
// 10 minutes in CI. All 38 tools' own specs would add about 18.
export const MAX_OWN_SPECS = 10;

// Repo-relative paths from git diff. A change to a tool's code also selects the tools that import
// it, directly or through another tool. Shared-only and unrelated diffs return null: CI keeps its
// smoke and security baseline. Never invoke Playwright with [].
export function testsForChanges(paths) {
  const changed = paths.map(path => path.replaceAll('\\', '/').replace(/^\.\//, ''));
  const selected = new Set(catalog.filter(t => changed.some(path => path.startsWith(t.dir) || t.paths.includes(path))));
  const sources = new Set(catalog.filter(t => changed.some(path => path.startsWith(t.dir) && reachesDependents(path))).map(t => t.id));
  // A Set visits entries added while it is iterated, so this follows whole chains.
  for (const source of sources) {
    for (const tool of catalog.filter(t => t.uses.includes(source))) {
      selected.add(tool);
      sources.add(tool.id);
    }
  }
  return plan(catalog.filter(t => selected.has(t)), selected.size <= MAX_OWN_SPECS);
}
