import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import { net01Tool } from './tool.ts';
import { CidrResultView } from './ui.tsx';

/** Renders a good result the way the page does, without a DOM. */
async function render(cidr: string, includeBinary = false): Promise<string> {
  const res = await executeTool(net01Tool, { cidr }, { includeBinary });
  if (!res.ok) throw new Error(`${cidr} did not calculate`);
  return renderToStaticMarkup(
    createElement(CidrResultView, { output: res.output, diagnostics: res.diagnostics, onSplit: () => {}, onPick: () => {} }),
  );
}

const labels = (html: string) => [...html.matchAll(/<dt[^>]*>([^<]+)<\/dt>/g)].map((m) => m[1]);

describe('NET-01 result hierarchy (#26)', () => {
  it('leads with Network, Usable hosts and Full block range, then the masks', async () => {
    const html = await render('10.42.5.17/24', true);
    expect(labels(html)).toEqual([
      'Network',
      'Usable hosts',
      'Full block range',
      'Netmask',
      'Wildcard mask',
      'Broadcast',
      'Binary netmask',
    ]);
    // The headline list comes first: nothing but the result above it.
    expect(html.indexOf('net01-headline')).toBeLessThan(html.indexOf('kv-grid'));
    expect(html).not.toContain('diagnostic-list');
  });

  it('puts the normalization note inside the Network card, right after its value', async () => {
    const html = await render('10.42.5.17/24');
    const network = html.indexOf('data-field="network"');
    const note = html.indexOf('data-field="normalized"');
    const usable = html.indexOf('>Usable hosts<');
    expect(network).toBeGreaterThan(-1);
    expect(note).toBeGreaterThan(network);
    expect(note).toBeLessThan(usable);
    // Nothing else between the value and the note: they are neighbouring <dd>s.
    expect(html.slice(network, note)).toMatch(/^data-field="network">10\.42\.5\.0\/24<\/dd><dd class="kpi-sub net01-normalized" $/);
    expect(html).toContain('Normalized from <span class="mono">10.42.5.17/24</span>');
    // It is no longer a separate diagnostic box above the result.
    expect(html).not.toContain('HOST_BITS_NORMALIZED');
  });

  it('shows no normalization note when the address is already the network', async () => {
    const html = await render('10.42.5.0/24');
    expect(html).not.toContain('data-field="normalized"');
  });

  it('reads the headline values for /24, /31, /32 and /0', async () => {
    const field = (html: string, name: string) =>
      html.match(new RegExp(`data-field="${name}"[^>]*>([^<]*)<`))?.[1];
    const h24 = await render('10.42.5.17/24');
    expect(field(h24, 'usableHosts')).toBe('254');
    expect(field(h24, 'usableRange')).toBe('10.42.5.1 – 10.42.5.254');
    // #35: the usable endpoints are labelled, so they read apart from the full block range.
    expect(h24).toContain(
      '<dd class="kpi-sub">Usable range <span class="mono" data-field="usableRange">10.42.5.1 – 10.42.5.254</span></dd>',
    );
    expect(field(h24, 'firstAddress')).toBe('10.42.5.0');
    expect(field(h24, 'lastAddress')).toBe('10.42.5.255');
    expect(field(h24, 'totalAddresses')).toBe('256');
    expect(h24).toContain('</span> addresses</dd>');

    const h31 = await render('192.0.2.7/31');
    expect(field(h31, 'usableHosts')).toBe('2');
    expect(field(h31, 'broadcast')).toContain('Not used for /31');

    const h32 = await render('192.0.2.7/32');
    expect(field(h32, 'usableHosts')).toBe('1');
    expect(h32).toContain('</span> address</dd>');

    const h0 = await render('0.0.0.0/0');
    expect(field(h0, 'totalAddresses')).toBe('4,294,967,296');
    expect(field(h0, 'lastAddress')).toBe('255.255.255.255');
  });

  it('keeps the raw JSON last, folded, with the full output', async () => {
    const html = await render('10.42.5.17/24');
    expect(html.lastIndexOf('<details class="raw-json">')).toBeGreaterThan(html.indexOf('result-note'));
    expect(html).not.toMatch(/<details[^>]* open/);
    expect(html).toContain('&quot;network&quot;: &quot;10.42.5.0/24&quot;');
  });
});
