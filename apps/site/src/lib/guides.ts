// Each tool's guide.md as text, read at build time, so the FAQ structured data comes from the same
// words the page renders (seo.ts extractFaq). Bundled into the static HTML only, never shipped as JS.
import { extractFaq, type FaqEntry } from './seo.ts';

const GUIDES = import.meta.glob<string>('../../../../packages/tools/*/guide.md', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export function guideFaq(toolId: string): FaqEntry[] {
  const key = Object.keys(GUIDES).find((k) => k.endsWith(`/packages/tools/${toolId}/guide.md`));
  return key ? extractFaq(GUIDES[key]!) : [];
}
