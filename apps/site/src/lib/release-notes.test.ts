import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { launchToolIds, newToolIds, releaseFeed, releaseNotes } from './release-notes.ts';
import { LIVE_TOOLS } from './registry.ts';

it('dates New badges from the first addition within the last 30 UTC calendar days', () => {
  const entry = (id: string, published: string, tools: string[]) => ({ id, published, tools, title: id, detail: '' });
  expect([...newToolIds([
    entry('new', '2026-12-05T23:59:00Z', ['NEW-01']),
    entry('recent', '2026-11-06T00:00:00Z', ['NEW-02', 'OLD-02']),
    entry('old', '2026-11-05T23:59:00Z', ['OLD-01', 'OLD-02']),
    entry('future', '2026-12-06T00:00:00Z', ['NEW-03']),
  ], new Date('2026-12-05T01:00:00Z'))]).toEqual(['NEW-01', 'NEW-02']);
});

it('never marks the launch catalog as New, even within 30 days or when a later entry mentions it', () => {
  const entry = (id: string, published: string, tools: string[], launch?: boolean) =>
    ({ id, published, tools, title: id, detail: '', ...(launch ? { launch } : {}) });
  const notes = [
    entry('after', '2026-12-04T00:00:00Z', ['NEW-01', 'BASE-02']),
    entry('launch-2', '2026-12-03T00:00:00Z', ['BASE-02'], true),
    entry('launch-1', '2026-12-01T00:00:00Z', ['BASE-01'], true),
  ];
  expect([...launchToolIds(notes)].sort()).toEqual(['BASE-01', 'BASE-02']);
  expect([...newToolIds(notes, new Date('2026-12-05T01:00:00Z'))]).toEqual(['NEW-01']);
});

it('keeps the launch baseline as the oldest block of the changelog, and no launch tool is New', () => {
  const launched = releaseNotes.filter((entry) => entry.launch);
  const after = releaseNotes.filter((entry) => !entry.launch);
  expect(launched.length).toBeGreaterThan(0);
  const lastLaunch = Math.max(...launched.map((entry) => Date.parse(entry.published)));
  for (const entry of after) expect(Date.parse(entry.published), entry.id).toBeGreaterThan(lastLaunch);
  const baseline = launchToolIds(releaseNotes);
  // Every tool in the launch catalog, checked at any build date (today and a week after launch).
  for (const when of [new Date(), new Date(lastLaunch + 7 * 86_400_000)]) {
    for (const id of newToolIds(releaseNotes, when)) expect(baseline.has(id), id).toBe(false);
  }
});

it('uses unique changelog anchors and known live tool IDs', () => {
  const live = new Set<string>(LIVE_TOOLS.map((tool) => tool.id));
  const ids = releaseNotes.map((entry) => entry.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(releaseNotes.every((entry) => Number.isFinite(Date.parse(entry.published)))).toBe(true);
  for (const id of releaseNotes.flatMap((entry) => entry.tools ?? [])) expect(live.has(id)).toBe(true);
});

it('never collides with static element IDs in BaseLayout or changelog.astro (#54)', () => {
  const sources = [
    readFileSync(new URL('../layouts/BaseLayout.astro', import.meta.url), 'utf8'),
    readFileSync(new URL('../pages/changelog.astro', import.meta.url), 'utf8'),
  ];
  const reserved = new Set<string>();
  for (const src of sources) {
    for (const match of src.matchAll(/\bid="([^"]+)"/g)) reserved.add(match[1]!);
  }
  expect(reserved.has('quick-open')).toBe(true);
  for (const entry of releaseNotes) {
    expect(reserved.has(entry.id), `changelog entry id "${entry.id}" collides with a layout element ID`).toBe(false);
  }
});

it('serializes titles and descriptions as XML and publishes absolute item links', () => {
  const feed = releaseFeed([
    { id: 'example', published: '2026-12-05T00:00:00Z', title: 'SQL & DDL', detail: 'x < y & y > "z"' },
  ], new URL('https://dataopskit.com'));
  expect(feed).toContain('<title>SQL &amp; DDL</title>');
  expect(feed).toContain('<description>x &lt; y &amp; y &gt; &quot;z&quot;</description>');
  expect(feed).toContain('<guid>https://dataopskit.com/changelog/#example</guid>');
  expect(feed).toContain('<pubDate>Sat, 05 Dec 2026 00:00:00 GMT</pubDate>');
});
