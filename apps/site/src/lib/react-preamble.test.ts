import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Tools mount React from plain page scripts, not Astro client: islands, so Astro never injects
// @vitejs/plugin-react's React Refresh preamble. Under `astro dev` every .tsx module then throws
// "can't detect preamble" and the tool never mounts (#32). Each script that imports React loads the
// preamble first; in builds the plugin serves it as an empty module.
const dir = fileURLToPath(new URL('../scripts/', import.meta.url));
const PREAMBLE = "import '@vitejs/plugin-react/preamble';";
const scripts = readdirSync(dir)
  .filter((f) => f.endsWith('.ts'))
  .map((f) => [f, readFileSync(dir + f, 'utf8')] as const)
  .filter(([, text]) => /^import .* from 'react(-dom\/client)?';$/m.test(text));

describe('React Refresh preamble in page scripts', () => {
  it('finds the scripts that mount React', () => {
    expect(scripts.map(([f]) => f)).toContain('mount-net-01.ts');
    expect(scripts.length).toBeGreaterThanOrEqual(20);
  });

  it.each(scripts)('%s imports the preamble before anything else', (_, text) => {
    const imports = text.split('\n').filter((line) => line.startsWith('import '));
    expect(imports[0]).toBe(PREAMBLE);
  });
});
