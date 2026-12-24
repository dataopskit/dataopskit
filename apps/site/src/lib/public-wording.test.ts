/**
 * Visitors never see our internal terms: the shared component's name, tool contract fields and
 * decision IDs. This reads the text in the source; tests/e2e/public-wording.spec.ts reads the pages.
 */
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { INTERNAL_TERMS } from '../../../../tests/internal-terms.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const files = (pattern: string) =>
  globSync(pattern, { cwd: root }).filter((f) => !/node_modules|\.test\.|\/fixtures\//.test(f)).sort();

/** The string literals, template text and JSX text of a TypeScript file: no comments, no code. */
function texts(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(root + path, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const code = [...files('packages/tools/*/*.{ts,tsx}'), ...files('packages/{ui,charts,engines}/src/**/*.{ts,tsx}'), ...files('apps/site/src/{lib,scripts}/**/*.ts')];
const prose = [...files('packages/tools/*/guide.md'), ...files('apps/site/src/content/**/*.{json,md}')];

describe('public wording', () => {
  it('finds the files it checks', () => {
    expect(code.length).toBeGreaterThan(100);
    expect(prose.length).toBeGreaterThan(60);
  });

  it.each(INTERNAL_TERMS)('no tool or page text says %s', (term) => {
    const inCode = code.filter((f) => texts(f).some((t) => term.test(t)));
    const inProse = prose.filter((f) => term.test(readFileSync(root + f, 'utf8')));
    expect([...inCode, ...inProse]).toEqual([]);
  });
});
