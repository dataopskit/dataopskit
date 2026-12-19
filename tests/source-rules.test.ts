// Code rules that a reviewer would otherwise have to catch by eye (AGENTS.md, "Rules for code"),
// checked over every source file. Each failure names the file, the line and what to do instead.
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const SKIP = /(?:^|\/)(?:node_modules|dist|vendor|\.astro|test-results)(?:\/|$)/;
const SOURCE = /\.(?:ts|tsx|astro|js|mjs)$/;
const SELF = 'tests/source-rules.test.ts';

const files = ['packages', 'apps/site', 'tests']
  .flatMap((dir) => readdirSync(new URL(dir, root), { recursive: true, encoding: 'utf8' }).map((path) => `${dir}/${path}`))
  .filter((path) => SOURCE.test(path) && !SKIP.test(path) && path !== SELF)
  .sort();

const isTest = (path: string) => /\.test\.tsx?$/.test(path) || path.startsWith('tests/');

interface Rule {
  name: string;
  /** What to do instead, shown with every violation. */
  fix: string;
  applies: (path: string) => boolean;
  pattern: RegExp;
  /** A line the rule must catch, and one it must leave alone. */
  bad: string;
  good: string;
}

const RULES: Rule[] = [
  {
    name: 'no eslint-disable comments',
    fix: 'ESLint is not set up in this repository, so the comment does nothing. Fix the code, or explain it in a plain comment.',
    applies: () => true,
    pattern: /eslint-disable/,
    bad: '    // eslint-disable-next-line react-hooks/exhaustive-deps',
    good: '    // Runs once, on mount.',
  },
  {
    name: 'no @ts-ignore or @ts-nocheck',
    fix: 'Fix the type. A test that checks a type error uses @ts-expect-error with a reason.',
    applies: () => true,
    pattern: /@ts-(?:ignore|nocheck)\b/,
    bad: '  // @ts-ignore',
    good: '  // @ts-expect-error: a number is refused',
  },
  {
    name: 'no HTML string sinks',
    fix: 'Render user data as text: React children, textContent or createElement (AGENTS.md). The CSP enforces Trusted Types, so these throw in the browser.',
    applies: (path) => !isTest(path),
    pattern: /\.(?:inner|outer)HTML\b|insertAdjacentHTML\s*\(|document\.write(?:ln)?\s*\(|dangerouslySetInnerHTML\s*[=:]/,
    bad: '  cell.innerHTML = name;',
    good: ' * Text renders through React (never innerHTML).',
  },
  {
    name: 'set:html only for build-time markup',
    fix: "Use set:html only for the page's renderToString output (initialHtml) or serializeJsonLd(...). Anything else renders as text.",
    applies: (path) => path.endsWith('.astro'),
    pattern: /set:html=\{(?!initialHtml\}|serializeJsonLd\()/,
    bad: '<div set:html={entry.detail} />',
    good: '  <div id="dat-05-root" slot="tool" set:html={initialHtml} />',
  },
  {
    name: 'no eval or Function constructor',
    fix: "The CSP has no 'unsafe-eval', and user code is parsed, never run (AGENTS.md).",
    applies: (path) => !isTest(path),
    pattern: /\beval\s*\(|\bnew Function\s*\(/,
    bad: '  const run = new Function("x", body);',
    good: '// Zod otherwise probes `new Function` while building an object schema.',
  },
  {
    name: 'no style props in React',
    fix: "style-src 'self' blocks style attributes. Add a class to a stylesheet in apps/site/src/styles/.",
    applies: (path) => path.endsWith('.tsx') && !isTest(path),
    pattern: /\bstyle=\{/,
    bad: '  <div style={{ width: 320 }}>',
    good: '  <div className="studio-table-wrap">',
  },
  {
    name: 'no web storage in logic.ts',
    fix: 'logic.ts is pure. Read storage in ui.tsx and pass values in. tsconfig.logic.json allows Node globals, which include sessionStorage, so this rule checks it.',
    applies: (path) => /^packages\/tools\/[^/]+\/logic\.ts$/.test(path),
    pattern: /\b(?:localStorage|sessionStorage)\b/,
    bad: '  const saved = localStorage.getItem(key);',
    good: '  const saved = options.saved;',
  },
  {
    name: "no bare 'zod' imports outside packages/core/src/zod.ts",
    fix: "Import from '@dataopskit/core/zod' instead so z.config({ jitless: true }) always runs before any Zod schema is built (strict CSP has no 'unsafe-eval').",
    applies: (path) => path !== 'packages/core/src/zod.ts' && !isTest(path),
    pattern: /\bfrom\s+['"]zod['"]|\bimport\s*\(\s*['"]zod['"]\s*\)/,
    bad: "import { z } from 'zod';",
    good: "import { z } from '@dataopskit/core/zod';",
  },
];

describe('source rules', () => {
  it('finds the source files', () => {
    expect(files).toContain('packages/core/src/runner.ts');
    expect(files).toContain('apps/site/src/layouts/ToolLayout.astro');
    expect(files).toContain('apps/site/public/sw.js');
    expect(files.some((path) => path.includes('node_modules'))).toBe(false);
  });

  describe.each(RULES.map((rule) => [rule.name, rule] as const))('%s', (_, rule) => {
    it('catches its example and leaves the comment alone', () => {
      expect(rule.pattern.test(rule.bad), rule.bad).toBe(true);
      expect(rule.pattern.test(rule.good), rule.good).toBe(false);
    });

    it('has no violations', () => {
      const found = files
        .filter(rule.applies)
        .flatMap((path) =>
          readFileSync(new URL(path, root), 'utf8')
            .split('\n')
            .flatMap((line, i) => (rule.pattern.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : [])),
        );
      expect(found, rule.fix).toEqual([]);
    });
  });
});
