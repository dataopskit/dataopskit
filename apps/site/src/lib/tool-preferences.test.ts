import { describe, expect, it } from 'vitest';
import { orderedToolIds, parseToolPreferences, serializeToolPreferences } from './tool-preferences.ts';

describe('tool preferences', () => {
  it('stores deduplicated tool IDs only', () => {
    const parsed = parseToolPreferences('{"version":1,"favorites":["SQL-04","SQL-04"],"recent":["DAT-03"],"input":"private"}');
    expect(parsed).toEqual({ favorites: ['SQL-04'], recent: ['DAT-03'] });
    expect(serializeToolPreferences(parsed!)).not.toContain('private');
    expect(parseToolPreferences('{"version":1,"favorites":["my data.csv"],"recent":[]}')).toBeNull();
    expect(parseToolPreferences('{"version":2,"favorites":[],"recent":[]}')).toBeNull();
  });

  it('orders favorites, recent tools and the rest with no duplicates or unknown tools', () => {
    expect(orderedToolIds(
      { favorites: ['SQL-04', 'NEW-99'], recent: ['DAT-03', 'SQL-04'] },
      ['NET-01', 'DAT-03', 'SQL-04', 'ORC-01'],
    )).toEqual(['SQL-04', 'DAT-03', 'NET-01', 'ORC-01']);
  });
});
