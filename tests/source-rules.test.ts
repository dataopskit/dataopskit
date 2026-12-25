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

/** Home imports some tools directly and gets the shared studio panels from data-studio.ts. */
const opensOnHome = new Set(
  files
    .filter((path) => /^apps\/site\/src\/scripts\/home-open-[a-z]+\.ts$/.test(path))
    .concat('apps/site/src/lib/data-studio.ts')
    .flatMap((path) => [...readFileSync(new URL(path, root), 'utf8').matchAll(/@dataopskit\/tool-([a-z]+-\d+)\/ui'/g)])
    .map((match) => `packages/tools/${match[1]!.toUpperCase()}/ui.tsx`),
);

const isTest = (path: string) => /\.test\.tsx?$/.test(path) || path.startsWith('tests/');

interface Rule {
  name: string;
  /** What to do instead, shown with every violation. */
  fix: string;
  applies: (path: string) => boolean;
  pattern: RegExp;
  /** Match against the full file text instead of line-by-line (catches multiline statements). */
  wholeFile?: boolean;
  /** One or more snippets the rule must catch, and one or more it must leave alone. */
  bad: string | readonly string[];
  good: string | readonly string[];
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
    wholeFile: true,
    pattern: /\bfrom(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)+['"]zod(?:\/[^'"]+)?['"]|\bimport\s*\((?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*['"]zod(?:\/[^'"]+)?['"](?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*\)/,
    bad: [
      "import { z } from 'zod';",
      "import { z } from 'zod/v4';",
      "import { z } from\n  'zod';",
      "const mod = await import(\n  'zod'\n);",
      "const mod = await import(\n  'zod/v4'\n);",
    ],
    good: [
      "import { z } from '@dataopskit/core/zod';",
      "import { z } from\n  '@dataopskit/core/zod';",
    ],
  },
  {
    name: "no page address in a tool that opens on the home page",
    fix: 'Build a share link from the tool, as in `${location.origin}/tools/${tool.slug}/${link.hash}`. On the home page, location.pathname is / and the link would open Home without the tool.',
    applies: (path) => opensOnHome.has(path),
    pattern: /\blocation\.(?:pathname|href)\b/,
    bad: ['copy(location.origin + location.pathname + link.hash);', 'const url = window.location.href;'],
    good: ['copy(`${location.origin}/tools/${tool.slug}/${link.hash}`);', 'if (isSampleHash(location.hash)) demo();'],
  },
  {
    name: 'no short URL.revokeObjectURL timers',
    fix: 'Give browser downloads at least 30 seconds (60_000 ms) before revoking the object URL so slow save dialogs do not fail.',
    applies: (path) => !isTest(path),
    pattern: /setTimeout\s*\([^;\n]*revokeObjectURL\([^)]*\)\s*,\s*\d{1,4}\b/,
    bad: ['setTimeout(() => URL.revokeObjectURL(url), 1000);', 'setTimeout(() => URL.revokeObjectURL(url), 0);'],
    good: ['setTimeout(() => URL.revokeObjectURL(url), 60_000);', 'setTimeout(() => URL.revokeObjectURL(a.href), 30000);'],
  },
];

const asList = (value: string | readonly string[]): readonly string[] =>
  typeof value === 'string' ? [value] : value;

describe('source rules', () => {
  it('finds the source files', () => {
    expect(files).toContain('packages/core/src/runner.ts');
    expect(files).toContain('apps/site/src/layouts/ToolLayout.astro');
    expect(files).toContain('apps/site/public/sw.js');
    expect(files.some((path) => path.includes('node_modules'))).toBe(false);
    expect([...opensOnHome]).toEqual(expect.arrayContaining(['packages/tools/DAT-05/ui.tsx', 'packages/tools/SWE-04/ui.tsx', 'packages/tools/SQL-04/ui.tsx']));
    expect([...opensOnHome].filter((path) => !files.includes(path))).toEqual([]);
  });

  describe.each(RULES.map((rule) => [rule.name, rule] as const))('%s', (_, rule) => {
    it('catches its example and leaves the comment alone', () => {
      for (const sample of asList(rule.bad)) {
        expect(rule.pattern.test(sample), sample).toBe(true);
      }
      for (const sample of asList(rule.good)) {
        expect(rule.pattern.test(sample), sample).toBe(false);
      }
    });

    it('has no violations', () => {
      const found = files.filter(rule.applies).flatMap((path) => {
        const content = readFileSync(new URL(path, root), 'utf8');
        if (rule.wholeFile) {
          const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`;
          const globalPattern = new RegExp(rule.pattern.source, flags);
          return Array.from(content.matchAll(globalPattern), (match) => {
            const line = content.slice(0, match.index ?? 0).split('\n').length;
            const snippet = match[0].replace(/\s+/g, ' ').trim();
            return `${path}:${line}: ${snippet}`;
          });
        }
        return content
          .split('\n')
          .flatMap((line, i) => (rule.pattern.test(line) ? [`${path}:${i + 1}: ${line.trim()}`] : []));
      });
      expect(found, rule.fix).toEqual([]);
    });
  });
});
