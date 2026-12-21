// Shared by verify:tool and changed-tool CI. No build or Astro/Vite loader needed.
import { readdirSync, readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const list = (dir) => readdirSync(new URL(dir, root)).sort();
const specs = list('tests/e2e/').filter(name => name.endsWith('.spec.ts'));
const studio = ['DAT-01', 'DAT-03', 'DAT-04', 'DAT-12', 'SQL-04', 'SQL-07'];
const studioPaths = ['apps/site/src/scripts/mount-data-studio.ts', 'apps/site/src/lib/data-studio.ts', 'apps/site/src/styles/data-studio.css'];
const registration = ['catalog', 'category-hubs', 'home-hero'];
const unique = values => [...new Set(values)].sort();

function describeTool(id) {
  const dir = 'packages/tools/' + id + '/';
  // The contract test checks these literal slugs against the actual Vite registry.
  const source = readFileSync(new URL(dir + 'tool.ts', root), 'utf8');
  const slug = source.match(/^\s*slug:\s*['"]([a-z0-9-]+)['"]/m)?.[1];
  if (!slug) throw Error('Cannot read a literal slug from ' + dir + 'tool.ts');
  const key = id.toLowerCase();
  const prefix = id === 'SNF-01' ? 'snowflake' : key;
  const dedicated = specs.filter(name => name === prefix + '.spec.ts' || name.startsWith(prefix + '-'))
    .map(name => 'tests/e2e/' + name);
  const unit = list(dir).filter(name => name.endsWith('.test.ts')).map(name => dir + name);
  if (!unit.length || !dedicated.length) throw Error('Missing unit or browser tests for ' + id + ' (scripts/tool-tests.mjs)');
  const paths = [
    'apps/site/src/pages/tools/' + slug + '.astro',
    'apps/site/src/scripts/mount-' + key + '.ts',
    'apps/site/src/styles/' + key + '.css',
    ...dedicated,
    ...(studio.includes(id) ? studioPaths : []),
  ];
  return { id, slug, dir, unit, dedicated, paths };
}

const catalog = list('packages/tools/').filter(name => /^[A-Z]+-\d+$/.test(name)).map(describeTool);

function plan(tools) {
  if (!tools.length) return null;
  const ids = tools.map(t => t.id);
  const slugs = tools.map(t => t.slug);
  const unit = unique(tools.flatMap(t => t.unit));
  const dedicated = unique(tools.flatMap(t => t.dedicated));
  const shared = [...registration, 'reflow'];
  if (ids.some(id => studio.includes(id))) shared.push('data-studio-gate');
  const whole = [...dedicated, ...shared.map(name => 'tests/e2e/' + name + '.spec.ts')];
  // Playwright greps the full title (including file). Run whole specs above, but
  // only matching slug/ID titles in the two parameterized suites. Live coverage
  // comes directly from live-results.spec.ts, without a second list of live IDs.
  const files = [...whole, 'tests/e2e/result-markup.spec.ts', 'tests/e2e/live-results.spec.ts'];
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

// Repo-relative paths from git diff. Shared-only and unrelated diffs return null:
// CI keeps its smoke and security baseline. Never invoke Playwright with [].
export function testsForChanges(paths) {
  const changed = paths.map(path => path.replaceAll('\\', '/').replace(/^\.\//, ''));
  return plan(catalog.filter(t => changed.some(path => path.startsWith(t.dir) || t.paths.includes(path))));
}
