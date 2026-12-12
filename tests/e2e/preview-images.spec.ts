import { expect, test } from '@playwright/test';
import previews from '../../apps/site/src/content/preview-images.json' with { type: 'json' };

test('campaign pages use their own static preview for both cards @smoke', async ({ page }) => {
  const pages = {
    'join-checker': previews['DAT-18'],
    'data-diff': previews['DAT-07'],
    'csv-file-load-doctor': previews['DAT-19'],
    'dbt-artifact-analyzer': previews['ORC-11'],
  };
  for (const [slug, image] of Object.entries(pages)) {
    await page.goto(`/tools/${slug}/`, { waitUntil: 'domcontentloaded' });
    for (const [attr, card] of [['property', 'og'], ['name', 'twitter']]) {
      await expect(page.locator(`meta[${attr}="${card}:image"]`)).toHaveAttribute('content', `https://dataopskit.com/og/${image.file}`);
      await expect(page.locator(`meta[${attr}="${card}:image:alt"]`)).toHaveAttribute('content', image.alt);
    }
  }
});
