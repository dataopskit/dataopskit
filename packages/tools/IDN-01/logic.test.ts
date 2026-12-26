import { describe, expect, it } from 'vitest';
import { decodeToolHash, encodeToolHash, executeTool } from '@dataopskit/core';
import fixtures from './fixtures/cases.json' with { type: 'json' };
import { formatJwtJson, IDN01_LIKELY_MS_THRESHOLD, IDN01_MAX_INPUT_BYTES, millisecondReading, segmentLengths, stripAuthorizationPrefix, tokenLifetime } from './logic.ts';
import { idn01Tool } from './tool.ts';

describe('IDN-01 JWT inspector', () => {
  for (const tc of fixtures.valid) {
    it(`decodes valid synthetic token: ${tc.name}`, async () => {
      const res = await executeTool(
        idn01Tool,
        { token: tc.token },
        { nowEpochSeconds: fixtures.fixedNowEpochSeconds },
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.output).toMatchObject(tc.expected);
        expect(res.output.warning).toContain('NOT verified');
        expect(res.diagnostics.map((d) => d.code)).toEqual(tc.diagnosticCodes);
      }
    });
  }

  for (const tc of fixtures.invalid) {
    it(`rejects invalid input: ${tc.name}`, async () => {
      const res = await executeTool(
        idn01Tool,
        { token: tc.token },
        { nowEpochSeconds: fixtures.fixedNowEpochSeconds },
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]?.code).toBe(tc.expectedCode);
      }
    });
  }

  it('rejects tokens exceeding the 128 KiB limit via schema validation', async () => {
    const huge = 'a'.repeat(IDN01_MAX_INPUT_BYTES + 1);
    const res = await executeTool(idn01Tool, { token: huge }, {});
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.diagnostics[0]?.code).toBe('INVALID_INPUT');
    }
  });

  it('forbids sharing input in URL hash (shareInput: "never", D-012)', () => {
    expect(idn01Tool.shareInput).toBe('never');
    const encoded = encodeToolHash(
      idn01Tool,
      { input: idn01Tool.sample.input, options: {} },
      { includeInput: true },
    );
    expect(encoded.ok).toBe(false);
    if (!encoded.ok) {
      expect(encoded.code).toBe('INPUT_SHARING_FORBIDDEN');
    }

    const crafted = btoa(
      JSON.stringify({ v: 1, tool: 'IDN-01', options: {}, input: idn01Tool.sample.input }),
    )
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    const decoded = decodeToolHash(idn01Tool, `#state=${crafted}`);
    expect(decoded).toEqual({ ok: true, options: {}, input: undefined });
  });

  it('runs the built-in synthetic sample deterministically with injected clock', async () => {
    const res = await executeTool(
      idn01Tool,
      idn01Tool.sample.input,
      { nowEpochSeconds: fixtures.fixedNowEpochSeconds },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.output.signatureVerified).toBe(false);
      expect(res.output.claims.sub).toBe('synthetic-user-001');
      expect(res.output.expiryObservation).toBe('Expiry timestamp is in the future');
    }
  });
});

describe('chart helpers (#140)', () => {
  it('segmentLengths counts each part, and refuses anything but three', () => {
    expect(segmentLengths(' aaa.bbbbb.cc ')).toEqual({ header: 3, payload: 5, signature: 2 });
    expect(segmentLengths('aaa.bbbbb.')).toEqual({ header: 3, payload: 5, signature: 0 });
    expect(segmentLengths('a.b')).toBeNull();
    expect(segmentLengths('a.b.c.d.e')).toBeNull();
  });

  it('a valid token is part way through its lifetime', () => {
    const l = tokenLifetime({ iat: 1000, exp: 2000 }, 1250)!;
    expect(l.state).toBe('valid');
    expect(l.elapsedPercent).toBe(25);
    expect(l.domain).toEqual({ start: 1000, end: 2000 });
    expect(l.marks.map((m) => m.key)).toEqual(['iat', 'now', 'exp']);
  });

  it('an expired token stretches the span to now', () => {
    const l = tokenLifetime({ iat: 1000, exp: 2000 }, 2600)!;
    expect(l.state).toBe('expired');
    expect(l.elapsedPercent).toBe(100);
    expect(l.domain).toEqual({ start: 1000, end: 2600 });
    expect(tokenLifetime({ iat: 1000, exp: 2000 }, 2000)!.state).toBe('expired');
  });

  it('a token before nbf is not yet valid, and nbf alone can start the lifetime', () => {
    const l = tokenLifetime({ iat: 1000, nbf: 1500, exp: 2000 }, 1200)!;
    expect(l.state).toBe('not-yet-valid');
    expect(l.marks.map((m) => m.key)).toEqual(['iat', 'now', 'nbf', 'exp']);
    const early = tokenLifetime({ nbf: 1500, exp: 2000 }, 900)!;
    expect(early.state).toBe('not-yet-valid');
    expect(early.start).toBe(1500);
    expect(early.elapsedPercent).toBe(0);
    expect(early.domain).toEqual({ start: 900, end: 2000 });
  });

  it('no lifetime without exp, without a start, with bad numbers, or with exp first', () => {
    expect(tokenLifetime({ iat: 1000 }, 1500)).toBeNull();
    expect(tokenLifetime({ exp: 2000 }, 1500)).toBeNull();
    expect(tokenLifetime({ iat: '1000', exp: 2000 }, 1500)).toBeNull();
    expect(tokenLifetime({ iat: 1000, exp: Number.NaN }, 1500)).toBeNull();
    expect(tokenLifetime({ iat: 3000, exp: 2000 }, 1500)).toBeNull();
    expect(tokenLifetime({ iat: 1000, exp: 1e300 }, 1500)).toBeNull();
  });
});

describe('Authorization and Bearer prefixes (#172)', () => {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = 1_700_000_000;
  const token = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'synthetic-user', exp: now + 600 })}.c2ln`;

  it.each([
    ['Bearer ', `Bearer ${token}`],
    ['lowercase bearer', `bearer ${token}`],
    ['Authorization: Bearer ', `Authorization: Bearer ${token}`],
    ['a header line with extra spaces', `  authorization:   BEARER\t${token}  `],
  ])('decodes a token pasted with %s', async (_label, pasted) => {
    const res = await executeTool(idn01Tool, { token: pasted }, { nowEpochSeconds: now });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.output.claims).toEqual({ sub: 'synthetic-user', exp: now + 600 });
      expect(res.output.signatureVerified).toBe(false);
      expect(res.diagnostics.map((d) => d.code)).toEqual(['SIGNATURE_NOT_VERIFIED', 'AUTH_PREFIX_REMOVED']);
    }
    expect(segmentLengths(pasted)).toEqual(segmentLengths(token));
  });

  it('adds no note for a bare token', async () => {
    const res = await executeTool(idn01Tool, { token }, { nowEpochSeconds: now });
    expect(res.ok && res.diagnostics.map((d) => d.code)).toEqual(['SIGNATURE_NOT_VERIFIED']);
  });

  it('strips only a leading prefix', () => {
    expect(stripAuthorizationPrefix(`Bearer ${token}`)).toEqual({ token, prefixRemoved: true });
    expect(stripAuthorizationPrefix(`Basic ${token}`)).toEqual({ token: `Basic ${token}`, prefixRemoved: false });
    expect(stripAuthorizationPrefix('Bearer')).toEqual({ token: '', prefixRemoved: true });
    expect(stripAuthorizationPrefix(`Bearer${token}`).prefixRemoved).toBe(false);
    expect(stripAuthorizationPrefix(`x Bearer ${token}`).prefixRemoved).toBe(false);
  });

  it('rejects a prefix with no token after it as empty', async () => {
    const res = await executeTool(idn01Tool, { token: 'Authorization: Bearer   ' }, {});
    expect(!res.ok && res.diagnostics[0]?.code).toBe('EMPTY_INPUT');
  });

  it('still flags alg "none" as unverified, and a future nbf as not yet valid, after a prefix', async () => {
    const unsecured = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ nbf: now + 60, exp: now + 600 })}.`;
    const res = await executeTool(idn01Tool, { token: `Bearer ${unsecured}` }, { nowEpochSeconds: now });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.output.header).toEqual({ alg: 'none', typ: 'JWT' });
      expect(res.output.signatureVerified).toBe(false);
      expect(res.output.signaturePresent).toBe(false);
      expect(res.output.notBeforeObservation).toBe('Not-before timestamp is in the future');
      expect(res.diagnostics.map((d) => d.code)).toEqual(['SIGNATURE_NOT_VERIFIED', 'AUTH_PREFIX_REMOVED', 'ALG_NONE']);
    }
  });
});

describe('millisecond dates and alg "none" (#5)', () => {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = 1_700_000_000;
  const decode = async (header: unknown, claims: unknown, signature = 'c2ln') => {
    const res = await executeTool(idn01Tool, { token: `${b64(header)}.${b64(claims)}.${signature}` }, { nowEpochSeconds: now });
    if (!res.ok) throw new Error('decode failed');
    return res;
  };

  it('hints when exp, nbf or iat look like milliseconds', async () => {
    const res = await decode({ alg: 'HS256' }, { iat: now * 1000, nbf: now * 1000, exp: (now + 600) * 1000 });
    const ms = res.diagnostics.filter((d) => d.code === 'LIKELY_MILLISECONDS');
    expect(ms.map((d) => [d.level, d.path])).toEqual([
      ['warning', 'claims.exp'],
      ['warning', 'claims.nbf'],
      ['warning', 'claims.iat'],
    ]);
    expect(ms[0]!.message).toContain(new Date((now + 600) * 1000).toISOString());
    expect(ms[0]!.message).toContain('divide by 1000');
  });

  it('does not hint for seconds, the threshold itself, or values too large to be milliseconds', async () => {
    const res = await decode({ alg: 'HS256' }, { iat: now, nbf: IDN01_LIKELY_MS_THRESHOLD, exp: 1e20 });
    expect(res.diagnostics.map((d) => d.code)).not.toContain('LIKELY_MILLISECONDS');
    expect(millisecondReading(IDN01_LIKELY_MS_THRESHOLD + 1)).toBe(new Date(IDN01_LIKELY_MS_THRESHOLD + 1).toISOString());
    expect(millisecondReading('1700000000000')).toBeNull();
  });

  it.each(['none', 'None', 'NONE'])('warns for alg %s, with or without a signature segment', async (alg) => {
    for (const sig of ['', 'c2ln']) {
      const res = await decode({ alg, typ: 'JWT' }, { sub: 'x' }, sig);
      const d = res.diagnostics.find((x) => x.code === 'ALG_NONE');
      expect(d).toMatchObject({ level: 'warning', path: 'header.alg' });
      expect(d!.message).toContain('unsigned');
    }
  });

  it('does not warn for a real algorithm', async () => {
    const res = await decode({ alg: 'RS256' }, { sub: 'x' });
    expect(res.diagnostics.map((d) => d.code)).toEqual(['SIGNATURE_NOT_VERIFIED']);
  });

  it('warns when iat is an unreadable NumericDate', async () => {
    const res = await decode({ alg: 'HS256' }, { sub: 'x', iat: '2026-01-01' });
    const d = res.diagnostics.find((x) => x.code === 'INVALID_NUMERIC_DATE');
    expect(d).toMatchObject({ level: 'warning', path: 'claims.iat' });
    expect(res.output.issuedAt).toContain('Invalid NumericDate');
  });

  it('warns when header.alg is not none but the signature segment is empty', async () => {
    const res = await decode({ alg: 'HS256', typ: 'JWT' }, { sub: 'x' }, '');
    const d = res.diagnostics.find((x) => x.code === 'EMPTY_SIGNATURE');
    expect(d).toMatchObject({ level: 'warning', path: 'signature' });
    expect(d!.message).not.toContain('HS256');
  });

  it('warns and escapes hidden BiDi and zero-width characters in claims and headers', async () => {
    const spoofed = 'user\u202Eadmin\u200B';
    const res = await decode({ alg: 'HS256', kid: 'k\u20661' }, { sub: spoofed });
    const d = res.diagnostics.find((x) => x.code === 'HIDDEN_UNICODE_CHARS');
    expect(d).toMatchObject({ level: 'warning', path: 'header.kid' });
    expect(d!.message).toContain('header.kid');
    expect(d!.message).toContain('claims.sub');
    expect(d!.message).toContain('U+202E');
    expect(d!.message).toContain('U+200B');
    expect(d!.message).toContain('U+2066');
    // Never include claim values in diagnostics.
    expect(d!.message).not.toContain('admin');

    const formatted = formatJwtJson(res.output.claims);
    expect(formatted).toContain('\\u202E');
    expect(formatted).toContain('\\u200B');
    expect(JSON.parse(formatted)).toEqual(res.output.claims);
  });

  it('keeps all lifetime marks within domain bounds when nbf or iat is after exp', () => {
    const nbfAfterExp = tokenLifetime({ iat: 1000, exp: 2000, nbf: 3000 }, 1500)!;
    expect(nbfAfterExp.domain).toEqual({ start: 1000, end: 3000 });
    for (const m of nbfAfterExp.marks) {
      expect(m.at).toBeGreaterThanOrEqual(nbfAfterExp.domain.start);
      expect(m.at).toBeLessThanOrEqual(nbfAfterExp.domain.end);
    }

    const iatAfterExp = tokenLifetime({ nbf: 1000, exp: 2000, iat: 3500 }, 1500)!;
    expect(iatAfterExp.domain).toEqual({ start: 1000, end: 3500 });
    for (const m of iatAfterExp.marks) {
      expect(m.at).toBeGreaterThanOrEqual(iatAfterExp.domain.start);
      expect(m.at).toBeLessThanOrEqual(iatAfterExp.domain.end);
    }
  });
});
