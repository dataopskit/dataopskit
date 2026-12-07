import { expect, test } from '@playwright/test';

test('tool feedback URLs carry only static metadata and never load GitHub during tool use', async ({ page }) => {
  const githubRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).hostname === 'github.com') githubRequests.push(request.url());
  });

  const path = '/tools/json-formatter/';
  await page.goto(path + '?private=QUERY_SENTINEL');
  const feedback = page.getByRole('navigation', { name: 'Tool feedback' });
  const original = await feedback.getByRole('link').evaluateAll((links) =>
    links.map((link) => link.getAttribute('href')!),
  );
  expect(original).toHaveLength(2);
  await page.getByRole('textbox', { name: 'JSON document' }).fill('{"private":"INPUT_SENTINEL"}');
  await page.getByRole('button', { name: 'Format JSON', exact: true }).click();

  const current = await feedback.getByRole('link').evaluateAll((links) =>
    links.map((link) => link.getAttribute('href')!),
  );
  expect(current).toEqual(original);
  for (const href of current) {
    const url = new URL(href);
    expect(url.origin + url.pathname).toBe('https://github.com/dataopskit/dataopskit/issues/new');
    expect([...url.searchParams.keys()]).toEqual(['title', 'body']);
    expect(url.searchParams.get('title')).toContain('[DAT-02]');
    expect(url.searchParams.get('body')).toContain('Page: ' + path);
    expect(url.searchParams.get('body')).toContain('Please use synthetic examples');
    expect(href).not.toContain('SENTINEL');
  }
  expect(githubRequests).toEqual([]);
});

test('home and 404 link to the tool idea template', async ({ page }) => {
  for (const path of ['/', '/feedback-test-missing-page/']) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(path === '/' ? 200 : 404);
    await expect(page.getByRole('link', { name: 'Suggest a tool' })).toHaveAttribute(
      'href', 'https://github.com/dataopskit/dataopskit/issues/new?template=tool-idea.md',
    );
  }
});
