import { readFileSync } from 'node:fs';
import previews from '../content/preview-images.json' with { type: 'json' };
import { describe, expect, it } from 'vitest';
import { previewMetadata } from './preview-image.ts';

const site = new URL('https://dataopskit.com');

describe('link preview metadata (#105)', () => {
  it('keeps the default preview on pages without an override', () => {
    const image = previewMetadata(site);
    expect(image.url).toBe('https://dataopskit.com/og/default.png');
    expect(image.alt).toContain('DataOpsKit');
  });

  it('uses the page’s static image and its matching alt text together', () => {
    const alt = '10 orders produce 13 rows in a left join.';
    expect(previewMetadata(site, { file: 'join-checker.png', alt })).toEqual({
      url: 'https://dataopskit.com/og/join-checker.png',
      width: 1200,
      height: 630,
      alt,
    });
  });

  it('rejects remote URLs, paths, other formats and empty descriptions', () => {
    for (const file of ['https://example.org/a.png', '//example.org/a.png', '../a.png', 'a.svg', 'a.png?q']) {
      expect(() => previewMetadata(site, { file, alt: 'Example' })).toThrow();
    }
    expect(() => previewMetadata(site, { file: 'example.png', alt: ' ' })).toThrow();
  });
});

it('ships each named preview as a 1200 × 630 PNG', () => {
  const files = Object.values(previews).map((image) => image.file);
  expect(new Set(files).size).toBe(files.length);
  for (const file of ['default.png', ...files]) {
    const png = readFileSync(new URL(`../../public/og/${file}`, import.meta.url));
    expect(png.subarray(0, 8).toString('hex'), file).toBe('89504e470d0a1a0a');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)], file).toEqual([1200, 630]);
  }
});
