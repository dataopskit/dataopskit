import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  groupReleaseNotes,
  launchToolIds,
  monthAnchor,
  newToolIds,
  RECENT_SHOWN,
  releaseFeed,
  releaseNotes,
  sortReleaseNotes,
} from './release-notes.ts';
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

it('keeps each entry in its own file, named after its id, with only known fields', () => {
  const dir = new URL('../content/changelog/', import.meta.url);
  const files = readdirSync(dir).sort();
  expect(files.length).toBe(releaseNotes.length);
  const optional = { tools: 'strings', pullRequests: 'numbers', launch: 'boolean' } as const;
  for (const file of files) {
    const entry = JSON.parse(readFileSync(new URL(file, dir), 'utf8')) as Record<string, unknown>;
    expect(file, 'file name').toBe(`${String(entry.id)}.json`);
    expect(entry.id, file).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(entry.published, `${file} published`).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    for (const field of ['title', 'detail'] as const) expect(typeof entry[field] === 'string' && entry[field] !== '', `${file} ${field}`).toBe(true);
    for (const [field, value] of Object.entries(entry)) {
      if (['id', 'published', 'title', 'detail'].includes(field)) continue;
      const kind = optional[field as keyof typeof optional];
      expect(kind, `${file}: unknown field "${field}"`).toBeDefined();
      if (kind === 'boolean') expect(value, `${file} ${field}`).toBe(true);
      else expect(Array.isArray(value) && value.every((v) => typeof v === (kind === 'strings' ? 'string' : 'number')), `${file} ${field}`).toBe(true);
    }
  }
});

it('orders entries newest first, and by id within the same second', () => {
  const entry = (id: string, published: string) => ({ id, published, title: id, detail: '' });
  const sorted = sortReleaseNotes([
    entry('b', '2026-12-01T00:00:00Z'),
    entry('c', '2026-12-02T00:00:00Z'),
    entry('a', '2026-12-01T00:00:00Z'),
  ]);
  expect(sorted.map((note) => note.id)).toEqual(['c', 'a', 'b']);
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
  // The month headings are element IDs too.
  for (const month of groupReleaseNotes(releaseNotes)) reserved.add(monthAnchor(month.id));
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

it('keeps the feed exactly as it was: the page’s months and folds never reach it', () => {
  const feed = releaseFeed([
    { id: 'second', published: '2027-01-02T09:30:00Z', title: 'Second', detail: 'Two', tools: ['NET-01'], pullRequests: [3] },
    { id: 'first', published: '2026-12-31T23:59:59Z', title: 'First', detail: 'One', launch: true },
  ], new URL('https://dataopskit.com'));
  expect(feed).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>DataOpsKit updates</title>
    <link>https://dataopskit.com/changelog/</link>
    <description>New tools and notable changes in DataOpsKit.</description>
    <atom:link href="https://dataopskit.com/rss.xml" rel="self" type="application/rss+xml" />
    <item>
      <title>Second</title>
      <description>Two</description>
      <link>https://dataopskit.com/changelog/#second</link>
      <guid>https://dataopskit.com/changelog/#second</guid>
      <pubDate>Sat, 02 Jan 2027 09:30:00 GMT</pubDate>
    </item>
    <item>
      <title>First</title>
      <description>One</description>
      <link>https://dataopskit.com/changelog/#first</link>
      <guid>https://dataopskit.com/changelog/#first</guid>
      <pubDate>Thu, 31 Dec 2026 23:59:59 GMT</pubDate>
    </item>
  </channel>
</rss>
`);
});

it('groups What’s new by UTC month: the newest few entries show, the rest of that month and every older month fold', () => {
  const entry = (id: string, published: string) => ({ id, published, title: id, detail: '' });
  const notes = sortReleaseNotes([
    entry('jan-2', '2027-01-02T00:00:00Z'),
    entry('jan-1', '2027-01-01T00:00:00Z'),
    // The last second of December in UTC, though it is already January east of Greenwich.
    entry('dec-31', '2026-12-31T23:59:59Z'),
    entry('dec-1', '2026-12-01T00:00:00Z'),
    entry('nov-30', '2026-11-30T23:00:00Z'),
  ]);
  const [jan2, jan1, dec31, dec1, nov30] = notes;
  expect(groupReleaseNotes(notes, 1)).toEqual([
    { id: '2027-01', label: 'January 2027', shown: [jan2], folded: [jan1] },
    { id: '2026-12', label: 'December 2026', shown: [], folded: [dec31, dec1] },
    { id: '2026-11', label: 'November 2026', shown: [], folded: [nov30] },
  ]);
  // A newest month within the limit folds nothing; older months still fold whole.
  expect(groupReleaseNotes(notes, 2).map((month) => [month.shown.length, month.folded.length])).toEqual([[2, 0], [0, 2], [0, 1]]);
  expect(groupReleaseNotes([], RECENT_SHOWN)).toEqual([]);
  expect(monthAnchor('2026-12')).toBe('month-2026-12');
});

it('lists every real entry exactly once, in feed order, with the newest RECENT_SHOWN entries showing', () => {
  const months = groupReleaseNotes(releaseNotes);
  expect(months.flatMap((month) => [...month.shown, ...month.folded])).toEqual(releaseNotes);
  expect(months[0]!.shown).toEqual(releaseNotes.slice(0, Math.min(RECENT_SHOWN, months[0]!.shown.length + months[0]!.folded.length)));
  expect(months.slice(1).every((month) => month.shown.length === 0)).toBe(true);
  expect(new Set(months.map((month) => month.id)).size).toBe(months.length);
});
