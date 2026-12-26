// Links people have already copied from the site must keep opening. fixtures/live-links.json has one
// for every tool that makes links, written by the release that was live on 2026-12-25 (b6357dd). Add
// links to it, but never regenerate it: a link that stops opening is a bug in the new code.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeToolHash, type ToolDef } from '@dataopskit/core';
import { LIVE_TOOLS } from '../apps/site/src/lib/registry.ts';

const PREFIX = '#state=';
const links = JSON.parse(readFileSync(new URL('./fixtures/live-links.json', import.meta.url), 'utf8')) as Record<string, string>;
const read = (hash: string) => JSON.parse(Buffer.from(hash.slice(PREFIX.length), 'base64url').toString()) as Record<string, unknown>;
const write = (payload: unknown) => PREFIX + Buffer.from(JSON.stringify(payload)).toString('base64url');

describe('links copied from the live site', () => {
  it.each(Object.entries(links))('%s still opens', (id, hash) => {
    const tool = LIVE_TOOLS.find((entry) => entry.id === id) as ToolDef<unknown, unknown, unknown>;
    const { v, options, input } = read(hash);
    expect(v).toBe(1);
    const expected = { ok: true, options, input: tool.shareInput === 'opt-in' ? input : undefined };
    expect(decodeToolHash(tool, hash)).toEqual(expected);

    // The site has always written a version. A hand-made link without one has always opened too.
    expect(decodeToolHash(tool, write({ tool: id, options, input }))).toEqual(expected);
  });
});
