import { describe, expect, it } from 'vitest';
import { OWNER, ownerLinks } from './owner.ts';
import { aboutJsonLd } from './seo.ts';

describe('owner links for the About page (#63)', () => {
  it('lists only the links the owner filled in, each an https URL', () => {
    const links = ownerLinks();
    expect(links.length).toBeLessThanOrEqual(OWNER.links.length);
    for (const l of links) expect(l.url).toMatch(/^https:\/\/[^\s]+$/);
    expect(links.map((l) => l.label)).toContain('SQL Crack');
  });

  it('puts the same links in the AboutPage structured data, and no sameAs when there are none', () => {
    const ld = aboutJsonLd({ name: OWNER.name, links: ownerLinks().map((l) => l.url) }) as {
      '@type': string;
      author: { name: string; sameAs?: string[] };
    };
    expect(ld['@type']).toBe('AboutPage');
    expect(ld.author.name).toBe('Buvan');
    expect(ld.author.sameAs).toEqual(ownerLinks().map((l) => l.url));
    expect(aboutJsonLd({ name: 'X', links: [] })).toMatchObject({ author: { '@type': 'Person', name: 'X' } });
    expect((aboutJsonLd({ name: 'X', links: [] }) as { author: object }).author).not.toHaveProperty('sameAs');
  });
});
