import { describe, expect, it } from 'vitest';
import { decodeToolHash, encodeToolHash, executeTool } from '@dataopskit/core';
import fixtures from './fixtures/cases.json' with { type: 'json' };
import { decodedJson, IDN01_LIKELY_MS_THRESHOLD, IDN01_MAX_DEPTH, IDN01_MAX_INPUT_BYTES, millisecondReading, segmentLengths, stripAuthorizationPrefix, tokenLifetime } from './logic.ts';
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

    const formatted = res.output.claimsJson;
    expect(decodedJson(res.output)).toContain('\\u202E');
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

describe('IDN-01 shows the token as it was written', () => {
  const part = (json: string) => Buffer.from(json).toString('base64url');
  const decode = (claims: string, header = '{"alg":"HS256"}') =>
    executeTool(idn01Tool, { token: `${part(header)}.${part(claims)}.c2ln` }, { nowEpochSeconds: 1_800_000_000 });

  it('keeps every digit of numbers JavaScript would round or drop', async () => {
    const res = await decode('{"uid":9007199254740993,"big":1e400,"price":1.10,"tiny":-0.0,"in":[12345678901234567890]}', '{"alg":"HS256","kid":9007199254740993}');
    if (!res.ok) throw new Error(JSON.stringify(res.diagnostics));
    expect(res.output.claimsJson).toBe('{\n  "uid": 9007199254740993,\n  "big": 1e400,\n  "price": 1.10,\n  "tiny": -0.0,\n  "in": [\n    12345678901234567890\n  ]\n}');
    expect(res.output.headerJson).toBe('{\n  "alg": "HS256",\n  "kid": 9007199254740993\n}');
    const copied = decodedJson(res.output);
    for (const number of ['"uid": 9007199254740993', '"big": 1e400', '"price": 1.10', '"kid": 9007199254740993']) expect(copied).toContain(number);
  });

  it('copies one valid JSON document with every field', async () => {
    const res = await decode('{"sub":"a\\nb","list":[1,{"x":[]}]}');
    if (!res.ok) throw new Error(JSON.stringify(res.diagnostics));
    const { headerJson, claimsJson, ...rest } = res.output;
    expect(JSON.parse(headerJson)).toEqual(res.output.header);
    expect(JSON.parse(claimsJson)).toEqual(res.output.claims);
    expect(decodedJson(res.output)).toBe(JSON.stringify(rest, null, 2));
  });

  it('reads claims nested up to the limit, and refuses deeper ones in plain words', async () => {
    // The claims object itself is the first level.
    const nested = (levels: number) => `{"a":${'['.repeat(levels - 1)}${']'.repeat(levels - 1)}}`;
    expect((await decode(nested(IDN01_MAX_DEPTH))).ok).toBe(true);
    for (const levels of [IDN01_MAX_DEPTH + 1, 6_000, 40_000]) {
      const res = await decode(nested(levels));
      expect(res.ok, `${levels} levels`).toBe(false);
      expect(res.diagnostics).toMatchObject([{ code: 'NESTING_LIMIT', message: expect.stringContaining('Payload error: ') }]);
    }
    const header = await decode('{}', nested(6_000));
    expect(header.diagnostics).toMatchObject([{ code: 'NESTING_LIMIT', message: expect.stringContaining('Header error: ') }]);
    expect(idn01Tool.limits.notes?.join(' ')).toContain(`${IDN01_MAX_DEPTH} levels`);
  });
});

describe('names repeated in the header or the claims', () => {
  const part = (json: string) => Buffer.from(json).toString('base64url');
  const decode = async (header: string, claims: string) => {
    const res = await executeTool(idn01Tool, { token: `${part(header)}.${part(claims)}.c2ln` }, { nowEpochSeconds: 1_800_000_000 });
    if (!res.ok) throw new Error(res.diagnostics[0]!.message);
    return { output: res.output, repeats: res.diagnostics.filter((d) => d.code === 'REPEATED_NAME'), codes: res.diagnostics.map((d) => d.code) };
  };
  const HS256 = '{"alg":"HS256"}';

  it.each([
    ['a claim', HS256, '{"admin":false,"admin":true}', 'claims', 'claims.admin'],
    ['a header field', '{"alg":"none","alg":"HS256"}', '{"sub":"a"}', 'header', 'header.alg'],
    ['a nested claim', HS256, '{"x":{"sub":"A","sub":"B"}}', 'claims', 'claims.x.sub'],
    ['a claim written with an escape', HS256, '{"admin":false,"\\u0061dmin":true}', 'claims', 'claims.admin'],
    ['a name in a list', HS256, '{"x":[1,{"a":1},{"b":{"c":1,"c":2}}]}', 'claims', 'claims.x[2].b.c'],
    ['a name that is not a plain word', HS256, '{"https://example.invalid/roles":1,"https://example.invalid/roles":2}', 'claims', 'claims["https://example.invalid/roles"]'],
    ['__proto__', HS256, '{"__proto__":1,"__proto__":2}', 'claims', 'claims.__proto__'],
    ['an empty name', HS256, '{"":1,"":2}', 'claims', 'claims[""]'],
  ])('warns about %s, with the part and the path', async (_name, header, claims, where, path) => {
    const { repeats } = await decode(header, claims);
    expect(repeats).toHaveLength(1);
    expect(repeats[0]).toMatchObject({ level: 'warning', path });
    expect(repeats[0]!.message).toBe(
      `The ${where} ${where === 'claims' ? 'use' : 'uses'} the same name more than once in one object: ${path}. Only the last value is shown here. Another program may read a different one or reject the token.`,
    );
  });

  it('warns about each part on its own, right after the signature warning', async () => {
    const { codes, repeats } = await decode('{"alg":"HS256","kid":"a","kid":"b"}', '{"sub":"a","sub":"b"}');
    expect(codes.slice(0, 3)).toEqual(['SIGNATURE_NOT_VERIFIED', 'REPEATED_NAME', 'REPEATED_NAME']);
    expect(repeats.map((d) => d.path)).toEqual(['header.kid', 'claims.sub']);
  });

  it('names a name once however often it repeats, and at most five', async () => {
    expect((await decode(HS256, '{"a":1,"a":2,"a":3}')).repeats[0]!.message).toContain('object: claims.a. Only');
    const seven = [...'abcdefg'].map((k) => `"${k}":1,"${k}":2`).join(',');
    expect((await decode(HS256, `{${seven}}`)).repeats[0]!.message).toContain('claims.a, claims.b, claims.c, claims.d, claims.e and 2 more. Only');
  });

  it('keeps the warning short, and shows hidden characters as escapes', async () => {
    const long = 'k'.repeat(5_000);
    const deep = `${`{"${long.slice(0, 50)}":`.repeat(100)}{"end":1,"end":2}${'}'.repeat(100)}`;
    const [longName] = (await decode(HS256, `{"${long}":1,"${long}":2}`)).repeats;
    const [deepName] = (await decode(HS256, deep)).repeats;
    for (const d of [longName!, deepName!]) expect(d.message.length).toBeLessThan(400);
    expect(deepName!.message).toMatch(/object: claims\.k+.*….*\.end\. Only/);
    const [hidden] = (await decode(HS256, '{"ad\u202Emin":1,"ad\u202Emin":2}')).repeats;
    expect(hidden!.message).toContain('claims["ad\\u202Emin"]');
    expect(hidden!.message).not.toContain('\u202E');
  });

  it('is quiet when a name is used in different objects', async () => {
    expect((await decode('{"alg":"HS256","sub":"h"}', '{"sub":"a","x":{"sub":"b"},"y":[{"sub":"c"},{"sub":"d"}]}')).repeats).toEqual([]);
  });

  it('leaves the shown and copied JSON as they were', async () => {
    const { output } = await decode(HS256, '{"id":1,"id":9007199254740993}');
    expect(output.claimsJson).toBe('{\n  "id": 9007199254740993\n}');
    expect(decodedJson(output)).not.toMatch(/REPEATED|more than once/);
  });

  it('reads a full-size token with nothing but repeats quickly', async () => {
    const claims = `{"x":${'['.repeat(120)}{${'"a":1,"a":1,"b":1,"b":1,'.repeat(3_800)}"z":1}${']'.repeat(120)}}`;
    const start = performance.now();
    expect((await decode(HS256, claims)).repeats[0]!.path).toMatch(/^claims\.x\[0\]/);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
