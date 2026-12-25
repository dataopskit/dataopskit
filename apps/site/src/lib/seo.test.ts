import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LIVE_TOOLS } from './registry.ts';
import {
  DESCRIPTION_MAX,
  FEATURED,
  HOME_DESCRIPTION,
  HOME_TITLE,
  TOOL_TITLES,
  categoryJsonLd,
  extractFaq,
  markdownToText,
  serializeJsonLd,
  toolDescription,
  toolJsonLd,
  toolTitle,
  websiteJsonLd,
} from './seo.ts';

const guide = (id: string) =>
  readFileSync(fileURLToPath(new URL(`../../../../packages/tools/${id}/guide.md`, import.meta.url)), 'utf8');

describe('page titles and descriptions (#54)', () => {
  it('gives every live tool a search title without its backlog ID', () => {
    for (const tool of LIVE_TOOLS) {
      expect(TOOL_TITLES[tool.id], `${tool.id} has no entry in TOOL_TITLES`).toBeTruthy();
      const title = toolTitle(tool);
      expect(title).toMatch(/ · DataOpsKit$/);
      expect(title).not.toContain(tool.id);
      expect(title.length, title).toBeLessThanOrEqual(80);
    }
  });

  it('keeps titles and descriptions unique across the home page and every tool', () => {
    const titles = [HOME_TITLE, ...LIVE_TOOLS.map(toolTitle)];
    const descriptions = [HOME_DESCRIPTION, ...LIVE_TOOLS.map(toolDescription)];
    expect(new Set(titles).size).toBe(titles.length);
    expect(new Set(descriptions).size).toBe(descriptions.length);
  });

  it('adds the privacy sentence only when it fits and the summary lacks one', () => {
    const base = { id: 'X-01', slug: 'x', name: 'X' };
    expect(toolDescription({ ...base, summary: 'Short summary.' })).toBe(
      'Short summary. Runs in your browser; nothing is uploaded.',
    );
    expect(toolDescription({ ...base, summary: 'Decode tokens locally in your browser.' })).toBe(
      'Decode tokens locally in your browser.',
    );
    const long = 'a'.repeat(DESCRIPTION_MAX - 10);
    expect(toolDescription({ ...base, summary: long })).toBe(long);
    expect(HOME_DESCRIPTION.length).toBeLessThanOrEqual(DESCRIPTION_MAX);
  });
});

describe('FAQ extraction from guides', () => {
  it('reads both "question, newline, answer" and "question then answer" paragraphs, and skips the rest', () => {
    const md = [
      '## Gotchas',
      '**Not a FAQ?** Before the FAQ heading.',
      '',
      '## FAQ',
      '',
      '**Is my file uploaded?** No. See [the guide](/x/) and `DevTools`.',
      '',
      '**Why *30* seconds?**',
      'A **runaway** query',
      'would freeze the engine.',
      '',
      '**Related tools:** [Other](/tools/other/).',
      '',
      '## References',
      '**After the FAQ?** Not included.',
    ].join('\n');
    expect(extractFaq(md)).toEqual([
      { question: 'Is my file uploaded?', answer: 'No. See the guide and DevTools.' },
      { question: 'Why 30 seconds?', answer: 'A runaway query would freeze the engine.' },
    ]);
  });

  it('returns nothing for a guide without an FAQ', () => {
    expect(extractFaq('## How to use\n\n**Is it?** yes')).toEqual([]);
    expect(extractFaq('## Examples\n\n**Try a sample** loads data.\n\n## Why is it late?\n\nLag.')).toEqual([]);
  });

  it('finds the FAQ of every guide that has one', () => {
    for (const tool of LIVE_TOOLS) {
      const md = guide(tool.id);
      const faq = extractFaq(md);
      if (/^## FAQ\s*$/m.test(md)) expect(faq.length, tool.id).toBeGreaterThan(0);
      for (const f of faq) {
        expect(f.question.endsWith('?')).toBe(true);
        expect(f.answer).not.toMatch(/\*\*|`|\]\(/);
      }
    }
  });

  it('strips inline markdown to plain text', () => {
    expect(markdownToText('Use **Make available offline**, then `SELECT 1` and [docs](https://x.y/).')).toBe(
      'Use Make available offline, then SELECT 1 and docs.',
    );
    expect(markdownToText('2 * 3 * 4 and *emphasis*')).toBe('2 * 3 * 4 and emphasis');
  });
});

describe('JSON-LD', () => {
  const tool = { id: 'NET-01', slug: 'ipv4-cidr-calculator', name: 'IPv4 CIDR Calculator', summary: 'Subnets.' };

  it('describes a tool page as a WebApplication with breadcrumbs, and an FAQPage only when there is an FAQ', () => {
    const ld = toolJsonLd(tool) as { '@graph': Array<Record<string, unknown>> };
    expect(ld['@graph'].map((n) => n['@type'])).toEqual(['WebApplication', 'BreadcrumbList']);
    const app = ld['@graph'][0]!;
    expect(app.url).toBe('https://dataopskit.com/tools/ipv4-cidr-calculator/');
    // No invented ratings, offers or prices.
    expect(app).not.toHaveProperty('aggregateRating');
    expect(app).not.toHaveProperty('offers');

    const withFaq = toolJsonLd(tool, [{ question: 'Q?', answer: 'A.' }]) as { '@graph': Array<Record<string, unknown>> };
    expect(withFaq['@graph'].map((n) => n['@type'])).toEqual(['WebApplication', 'BreadcrumbList', 'FAQPage']);
  });

  it('puts the category hub between Home and the tool in the breadcrumb when given (#117)', () => {
    type Crumbs = { itemListElement: Array<{ position: number; name: string; item: string }> };
    const plain = (toolJsonLd(tool) as { '@graph': Crumbs[] })['@graph'][1]!;
    expect(plain.itemListElement.map((c) => c.position)).toEqual([1, 2]);
    const ld = toolJsonLd(tool, [], { name: 'Networking', path: '/categories/networking/' }) as {
      '@graph': Crumbs[];
    };
    expect(ld['@graph'][1]!.itemListElement).toEqual([
      { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://dataopskit.com/' },
      { '@type': 'ListItem', position: 2, name: 'Networking', item: 'https://dataopskit.com/categories/networking/' },
      { '@type': 'ListItem', position: 3, name: 'IPv4 CIDR Calculator', item: 'https://dataopskit.com/tools/ipv4-cidr-calculator/' },
    ]);
  });

  it('describes a category hub as a CollectionPage listing its tools, with breadcrumbs (#117)', () => {
    const ld = categoryJsonLd({
      name: 'Networking',
      path: '/categories/networking/',
      heading: 'Networking tools',
      description: 'Subnet tools.',
      tools: [tool, { id: 'NET-02', slug: 'ipv4-address-classifier', name: 'IPv4 Address Classifier', summary: 'x' }],
    }) as { '@context': string; '@graph': Array<Record<string, unknown>> };
    expect(ld['@context']).toBe('https://schema.org');
    expect(ld['@graph'].map((n) => n['@type'])).toEqual(['CollectionPage', 'BreadcrumbList']);
    const page = ld['@graph'][0]!;
    expect(page).toMatchObject({
      url: 'https://dataopskit.com/categories/networking/',
      name: 'Networking tools',
      isPartOf: { '@id': 'https://dataopskit.com/#website' },
      mainEntity: {
        '@type': 'ItemList',
        numberOfItems: 2,
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'IPv4 CIDR Calculator', url: 'https://dataopskit.com/tools/ipv4-cidr-calculator/' },
          { '@type': 'ListItem', position: 2, name: 'IPv4 Address Classifier', url: 'https://dataopskit.com/tools/ipv4-address-classifier/' },
        ],
      },
    });
    expect(ld['@graph'][1]).toMatchObject({
      itemListElement: [
        { position: 1, item: 'https://dataopskit.com/' },
        { position: 2, name: 'Networking', item: 'https://dataopskit.com/categories/networking/' },
      ],
    });
  });

  it('describes the home page as a WebSite', () => {
    expect(websiteJsonLd()).toMatchObject({ '@type': 'WebSite', url: 'https://dataopskit.com/' });
  });

  it('serializes so no text can close the script element', () => {
    const out = serializeJsonLd({ text: '</script><b>&\u2028' });
    expect(out).not.toMatch(/[<>&\u2028]/);
    expect(JSON.parse(out)).toEqual({ text: '</script><b>&\u2028' });
  });
});

describe('featured tools on the home page', () => {
  it('names live tools and committed light and dark screenshots', () => {
    const ids = new Set(LIVE_TOOLS.map((t) => t.id));
    for (const f of FEATURED) {
      expect(ids.has(f.id), f.id).toBe(true);
      expect(f.alt.length).toBeGreaterThan(20);
      for (const theme of ['light', 'dark']) {
        const file = new URL(`../../public/screens/${f.screen}-${theme}.webp`, import.meta.url);
        expect(existsSync(fileURLToPath(file)), `${f.screen}-${theme}.webp`).toBe(true);
      }
    }
  });
});
