import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { detectPaste, PASTE_SOURCE, type PasteDetection } from '@dataopskit/core/detect-text';
import { sendHandoff, takeHandoff } from '@dataopskit/core/handoff';
import type { ToolDef } from '@dataopskit/core';
import { LIVE_TOOLS } from './registry.ts';
import { PASTE_IN_PLACE, PASTE_RECEIVERS, pasteCatalog, pasteStatus } from './paste-offers.ts';

class MemoryStorage {
  readonly data = new Map<string, string>();
  getItem = (key: string) => this.data.get(key) ?? null;
  setItem = (key: string, value: string) => void this.data.set(key, value);
  removeItem = (key: string) => void this.data.delete(key);
}

const b64url = (s: string) => Buffer.from(s).toString('base64url');
const JWT = `${b64url('{"alg":"HS256","typ":"JWT"}')}.${b64url('{"sub":"synthetic","exp":1893456000}')}.c2lnbmF0dXJl`;

/** One paste of each kind a tool here reads, all valid input for every tool offered. */
const PASTES = [
  `Bearer ${JWT}`,
  '*/5 * * * *',
  '0 9 * * MON-FRI',
  '0 0/15 9-17 ? * MON-FRI',
  '@daily',
  '1700000000',
  '1700000000123',
  '2026-12-02T18:30:00Z',
  '2026-12-02T18:30:00+05:30',
  '100.64.1.20',
  '10.42.5.17/24',
  '2001:db8::/48',
  '2001:db8::1',
  'prod 10.0.0.0/16\nstaging 10.1.0.0/16',
  '{"pipeline":"daily_orders","retries":3}',
  'SELECT region, count(*) FROM orders GROUP BY region',
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const byId = new Map<string, ToolDef<any, any, any>>(LIVE_TOOLS.map((t) => [t.id, t]));
const match = (text: string) => {
  const d = detectPaste(text);
  if (d.kind !== 'match') throw new Error(`no match for ${text}`);
  return d;
};

describe('pasteCatalog', () => {
  it('lists the live receivers and in-place tools, by registry order, with names and slugs only', () => {
    const catalog = pasteCatalog(LIVE_TOOLS);
    expect(catalog.map((t) => t.id).sort()).toEqual([...PASTE_RECEIVERS, ...PASTE_IN_PLACE].sort());
    for (const tool of catalog) {
      expect(Object.keys(tool).sort()).toEqual(['id', 'inPlace', 'name', 'slug']);
      expect(tool.inPlace).toBe(PASTE_IN_PLACE.has(tool.id));
    }
  });

  it('never passes input through storage to a tool whose input is never shared', () => {
    for (const tool of pasteCatalog(LIVE_TOOLS)) {
      if (byId.get(tool.id)!.shareInput === 'never') expect(tool.inPlace, tool.id).toBe(true);
    }
    const fake = { ...byId.get('NET-01')!, shareInput: 'never' as const };
    expect(pasteCatalog([fake])).toEqual([]);
  });

  it('only names receivers whose page reads the hand-off, with a #state= link read first', () => {
    for (const id of PASTE_RECEIVERS) {
      const ui = readFileSync(new URL(`../../../../packages/tools/${id}/ui.tsx`, import.meta.url), 'utf8');
      expect(ui, id).toMatch(/takeHandoff\(sessionStore\(\), \w+Tool\)/);
      expect(ui, id).toMatch(/restoreLink\((?:window\.)?location\.hash[,)]/);
    }
  });
});

describe('every offered paste fits its tool', () => {
  it.each(PASTES)('%s', async (text) => {
    const d = match(text);
    for (const candidate of d.candidates) {
      const tool = byId.get(candidate.id);
      expect(tool, candidate.id).toBeDefined();
      if (!PASTE_RECEIVERS.has(candidate.id)) continue;
      // Through the real hand-off: the receiving page gets the paste merged onto its sample.
      const storage = new MemoryStorage();
      expect(sendHandoff(storage, PASTE_SOURCE, tool!, candidate.handoff)).toMatchObject({ ok: true });
      const taken = takeHandoff(storage, tool!);
      expect(taken.ok && taken.handoff, `${candidate.id} ${JSON.stringify(taken)}`).toBeTruthy();
      if (!taken.ok || !taken.handoff) continue;
      expect(taken.handoff.from).toBe('paste');
      expect(taken.handoff.input).toMatchObject(candidate.handoff.input!);
      // And the tool reads it: nothing here offers a tool for input it then refuses. SQL Studio
      // needs the DuckDB engine to run, so only its schema check (above) applies here.
      if (candidate.id === 'SQL-04') continue;
      const result = await tool!.run(taken.handoff.input as never, taken.handoff.options as never, { signal: new AbortController().signal });
      expect(result.ok, `${candidate.id}: ${JSON.stringify(result.diagnostics)}`).toBe(true);
    }
  });

  it('gives the JWT Inspector the bare token, which it decodes', async () => {
    const candidate = match(`Bearer ${JWT}`).candidates[0]!;
    expect(candidate.id).toBe('IDN-01');
    const tool = byId.get('IDN-01')!;
    const result = await tool.run(candidate.handoff.input as never, {} as never, { signal: new AbortController().signal });
    expect(result.ok).toBe(true);
  });
});

describe('pasteStatus', () => {
  const unknown: PasteDetection = { kind: 'unknown' };
  it('names the snippet and says nothing runs, without repeating the paste', () => {
    const d = match('*/5 * * * *');
    const text = pasteStatus(d, 2, 0);
    expect(text).toBe('Pasted text: Cron expression (5 fields). Open it in a tool below; nothing runs until you run it there.');
    expect(text).not.toContain('*/5');
    expect(pasteStatus(match('100.64.1.20'), 1, 0)).toContain('Open it in the tool below');
  });

  it('says what the tools read when nothing matched, or when no live tool takes the match', () => {
    expect(pasteStatus(unknown, 0, 0)).toMatch(/^No tool here recognizes that paste\. Try a JWT, cron expression/);
    expect(pasteStatus(match('*/5 * * * *'), 0, 0)).toBe(pasteStatus(unknown, 0, 0));
  });

  it('says when a paste is too large to pass on', () => {
    expect(pasteStatus(match('{}'), 1, 1)).toBe('Pasted text: JSON. It is too large to pass on, so open the tool and paste it there.');
  });
});
