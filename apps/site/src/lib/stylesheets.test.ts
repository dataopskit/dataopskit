import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// A rule left open (a merge once dropped a "}" in data-studio.css) swallows every rule after it,
// and browsers report nothing: the build passes and the styles silently stop applying (#163).
const dir = fileURLToPath(new URL('../styles/', import.meta.url));
const sheets = readdirSync(dir).filter((f) => f.endsWith('.css'));

/** The deepest unmatched "{" left at the end, or -1 if a "}" closes nothing. Comments and strings are skipped. */
function openRules(css: string): number {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  let depth = 0;
  for (const ch of text) {
    if (ch === '{') depth++;
    else if (ch === '}' && --depth < 0) return -1;
  }
  return depth;
}

describe('site stylesheets', () => {
  it('finds the stylesheets', () => {
    expect(sheets).toContain('global.css');
    expect(sheets).toContain('data-studio.css');
  });

  it.each(sheets)('%s closes every rule it opens', (file) => {
    expect(openRules(readFileSync(dir + file, 'utf8'))).toBe(0);
  });

  it('notices a rule left open or a stray close', () => {
    expect(openRules('.a { color: red;\n/* note } */\n.b { margin: 0; }')).toBe(1);
    expect(openRules('.a { content: "}"; }')).toBe(0);
    expect(openRules('.a { } }')).toBe(-1);
  });
});
