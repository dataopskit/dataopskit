// The privacy page (/privacy/) lists exactly what the site keeps in the browser. These checks read
// the source, so a new storage key, or a changed limit, fails here until the page says so too.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { HANDOFF_KEY, HANDOFF_TTL_MS, MAX_HANDOFF_BYTES } from '@dataopskit/core/handoff';
import { describe, expect, it } from 'vitest';
import { FULL_WIDTH_KEY } from './full-width.ts';
import { TOOL_PREFERENCES_KEY } from './tool-preferences.ts';

const ROOT = new URL('../../../../', import.meta.url).pathname;
const page = readFileSync(new URL('../pages/privacy.astro', import.meta.url), 'utf8');
const SOURCE = /\.(?:ts|tsx|js|mjs|astro)$/;
const SKIP = /(?:^|\/)(?:node_modules|dist|fixtures)\/|\.test\.tsx?$|\.d\.ts$/;

/** Site code that runs in the browser: the site's src and public folders and every package's code. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const rel = relative(ROOT, path);
    if (SKIP.test(`${rel}/`) || SKIP.test(rel)) return [];
    if (statSync(path).isDirectory()) return sources(path);
    return SOURCE.test(name) ? [path] : [];
  });
}

const files = [join(ROOT, 'apps/site/src'), join(ROOT, 'apps/site/public'), join(ROOT, 'packages')].flatMap(sources);
const texts = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]));

/** A string constant by name: from the same file first, then from any file that exports it. */
function constant(name: string, file: string): string | undefined {
  const pattern = new RegExp(`\\bconst ${name}\\s*=\\s*['"]([^'"]+)['"]`);
  const own = texts.get(file)!.match(pattern)?.[1];
  if (own) return own;
  for (const text of texts.values()) {
    const exported = text.match(new RegExp(`export ${pattern.source}`))?.[1];
    if (exported) return exported;
  }
  return undefined;
}

/** Every key the site writes with setItem, with the file that writes it. */
function writtenKeys(): Map<string, string> {
  const keys = new Map<string, string>();
  for (const [file, text] of texts) {
    for (const match of text.matchAll(/\.setItem\(\s*(?:(['"])([^'"]+)\1|([A-Za-z_$][\w$]*))/g)) {
      const key = match[2] ?? constant(match[3]!, file);
      expect(key, `${relative(ROOT, file)}: cannot resolve the key "${match[3]}"`).toBeDefined();
      keys.set(key!, relative(ROOT, file));
    }
  }
  return keys;
}

describe('the privacy page matches what the site stores', () => {
  it('finds the keys it knows the site writes', () => {
    const keys = writtenKeys();
    for (const key of ['dataopskit:theme', 'dataopskit:offline-release', FULL_WIDTH_KEY, TOOL_PREFERENCES_KEY, HANDOFF_KEY]) {
      expect(keys.has(key), key).toBe(true);
    }
  });

  it('names every key the site writes', () => {
    for (const [key, file] of writtenKeys()) {
      expect(page.includes(`<code>${key}</code>`), `${key} (written in ${file}) is missing from privacy.astro`).toBe(true);
    }
  });

  it('gives the same limits as the code', () => {
    const recent = readFileSync(new URL('./tool-preferences.ts', import.meta.url), 'utf8').match(/const MAX_RECENT = (\d+);/)?.[1];
    expect(recent).toBeDefined();
    expect(page).toContain(`up to ${recent} tools you opened recently`);
    expect(page).toContain(`up to ${MAX_HANDOFF_BYTES / 1024} KiB`);
    expect(page).toContain(`older than ${HANDOFF_TTL_MS / 1000} seconds`);
  });

  it('names the controls by the words they show', () => {
    const layout = readFileSync(new URL('../layouts/BaseLayout.astro', import.meta.url), 'utf8');
    for (const label of ['Clear preferences and offline copy', 'Remove offline copy', 'Make available offline']) {
      expect(layout, label).toContain(label);
      expect(page, label).toContain(label);
    }
    const share = files.filter((file) => /packages\/tools\/[^/]+\/ui\.tsx$/.test(file)).map((file) => texts.get(file)!);
    for (const label of ['Copy share link', 'Include input in link']) {
      expect(share.some((text) => text.includes(label)), label).toBe(true);
      expect(page, label).toContain(label);
    }
  });
});
