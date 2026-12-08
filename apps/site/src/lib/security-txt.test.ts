import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// public/.well-known/security.txt (RFC 9116). Expires is required; this test fails a month before
// it passes, as the reminder to move it about a year ahead.
const text = readFileSync(new URL('../../public/.well-known/security.txt', import.meta.url), 'utf8');
const fields = (name: string) =>
  text
    .split('\n')
    .filter((line) => line.startsWith(`${name}: `))
    .map((line) => line.slice(name.length + 2).trim());

describe('security.txt', () => {
  it('names the private reporting channels from SECURITY.md', () => {
    const security = readFileSync(new URL('../../../../SECURITY.md', import.meta.url), 'utf8');
    expect(fields('Contact')).toEqual([
      'https://github.com/dataopskit/dataopskit/security/advisories/new',
      'mailto:security@dataopskit.com',
    ]);
    expect(security).toContain('https://github.com/dataopskit/dataopskit/security/advisories/new');
    expect(security).toContain('security@dataopskit.com');
    expect(fields('Canonical')).toEqual(['https://dataopskit.com/.well-known/security.txt']);
  });

  it('has one Expires date, at least 30 days and at most a year ahead', () => {
    const expires = fields('Expires');
    expect(expires).toHaveLength(1);
    const when = Date.parse(expires[0]!);
    const day = 24 * 60 * 60 * 1000;
    expect(when - Date.now(), 'Expires is under 30 days away: move it about a year ahead').toBeGreaterThan(30 * day);
    expect(when - Date.now(), 'RFC 9116 recommends Expires less than a year ahead').toBeLessThan(366 * day);
  });
});
