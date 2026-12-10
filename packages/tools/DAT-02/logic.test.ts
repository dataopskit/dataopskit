import { describe, expect, it } from 'vitest';
import { decodeToolHash, encodeToolHash, executeTool } from '@dataopskit/core';
import fixtures from './fixtures.json';
import {
  findSecretHints,
  formatJson,
  LIVE_MAX_BYTES,
  liveSized,
  MAX_DEPTH,
  MAX_INPUT_BYTES,
  MAX_NODES,
  scanStringTokens,
  SECRET_SCAN_LIMIT,
  syntaxDiagnostic,
  type JsonOptions,
} from './logic.ts';
import { dat02Tool } from './tool.ts';
const compact: JsonOptions = { mode: 'compact', indent: '2', sortKeys: false };
const run = (text: string, options = compact) => formatJson({ text }, options);
const code = (text: string) => run(text).diagnostics[0]?.code;

describe('DAT-02 fixtures', () => {
  for (const f of fixtures)
    it(f.name, () => {
      const result = run(f.input, f.options as JsonOptions);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      if (!result.ok) return;
      expect(result.output.formatted).toBe(f.expected);
      expect([
        result.output.keyCount,
        result.output.objectCount,
        result.output.arrayCount,
        result.output.maxDepth,
      ]).toEqual(f.stats);
      expect(result.output.inputBytes).toBe(
        new TextEncoder().encode(f.input).byteLength,
      );
      expect(result.output.outputBytes).toBe(
        new TextEncoder().encode(f.expected).byteLength,
      );
      expect(JSON.parse(result.output.formatted)).toEqual(JSON.parse(f.input));
    });
});
it.each(['', ' \n\t'])('handles empty input %j', (text) =>
  expect(code(text)).toBe('EMPTY_INPUT'),
);
it.each([
  '{',
  '{"a":1,}',
  '[1,]',
  "{'a':1}",
  '{a:1}',
  '//comment\n{}',
  '{"x":undefined}',
  'NaN',
  'Infinity',
  '01',
  'true false',
  '{}\n{}',
  '\ufeff{}',
  '"\n"',
])('rejects strict-JSON violation %j', (text) =>
  expect(code(text)).toBe('INVALID_JSON'),
);
it.each(['true', 'false', '42', '-12.5e2', '"text"'])(
  'accepts scalar roots %s',
  (text) => {
    const result = run(text);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.output.rootType).toBe(typeof JSON.parse(text));
  },
);
it('keeps dangerous-looking keys as inert data', () => {
  const text =
    '{"__proto__":{"polluted":true},"constructor":"<img src=x onerror=alert(1)>"}';
  const result = run(text, { ...compact, sortKeys: true });
  expect(result.ok).toBe(true);
  if (result.ok)
    expect(JSON.parse(result.output.formatted)).toEqual(JSON.parse(text));
  expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
});
it('reports native duplicate-key and numeric semantics', () => {
  expect(run('{"a":1,"a":2}').diagnostics[0]?.message).toContain(
    'duplicate keys keep the last',
  );
  const rounded = run('9007199254740993');
  expect(rounded.ok).toBe(true);
  if (rounded.ok) expect(rounded.output.formatted).toBe('9007199254740992');
  expect(rounded.diagnostics.map((d) => d.code)).toContain('UNSAFE_INTEGER');
  expect(code('1e400')).toBe('NUMBER_RANGE');
  expect(code('-1e400')).toBe('NUMBER_RANGE');
  const zero = run('-0');
  if (zero.ok) expect(zero.output.formatted).toBe('0');
});
it('reports offsets from native V8 and Firefox messages and omits unavailable positions', () => {
  expect(
    syntaxDiagnostic('{\r\n"a":\r\n}', 'Unexpected token at position 9')
      .message,
  ).toContain('Line 3, column 1 (UTF-16 offset 9)');
  expect(
    syntaxDiagnostic(
      '{\r\n"a":\r\n}',
      'JSON.parse: unexpected character at line 3 column 1 of the JSON data',
    ).message,
  ).toContain('offset 9');
  expect(
    syntaxDiagnostic('{', 'Unexpected end of JSON input').message,
  ).toContain('offset 1');
  expect(
    syntaxDiagnostic('x', 'JSON Parse error: Unexpected identifier').message,
  ).not.toContain('offset');
});
it('enforces the UTF-8 byte limit including its exact boundary', () => {
  expect(run('"' + 'x'.repeat(MAX_INPUT_BYTES - 2) + '"').ok).toBe(true);
  expect(code('x'.repeat(MAX_INPUT_BYTES + 1))).toBe('INPUT_LIMIT');
  expect(code('"' + '😀'.repeat(MAX_INPUT_BYTES / 4) + '"')).toBe(
    'INPUT_LIMIT',
  );
});
it('bounds deep inputs without recursive traversal failure', () => {
  expect(run('['.repeat(MAX_DEPTH) + ']'.repeat(MAX_DEPTH)).ok).toBe(true);
  expect(code('['.repeat(MAX_DEPTH + 1) + ']'.repeat(MAX_DEPTH + 1))).toBe(
    'NESTING_LIMIT',
  );
  expect(code('['.repeat(10_000) + '0' + ']'.repeat(10_000))).toBe(
    'NESTING_LIMIT',
  );
});
it('bounds parsed values including wide arrays', () => {
  expect(
    run(
      '[' +
        Array(MAX_NODES - 1)
          .fill('0')
          .join(',') +
        ']',
    ).ok,
  ).toBe(true);
  expect(code('[' + Array(MAX_NODES).fill('0').join(',') + ']')).toBe(
    'NODE_LIMIT',
  );
});
it('bounds pretty output expansion while allowing compact mode', () => {
  const text =
    '['.repeat(120) + Array(50_000).fill('0').join(',') + ']'.repeat(120);
  expect(run(text).ok).toBe(true);
  expect(
    run(text, { mode: 'pretty', indent: '4', sortKeys: false }).diagnostics[0]
      ?.code,
  ).toBe('OUTPUT_LIMIT');
});
it('validates the contract and opt-in links without executing imported input', async () => {
  expect(
    (
      await executeTool(
        dat02Tool,
        { text: '{}' },
        { ...compact, mode: 'invalid' },
      )
    ).diagnostics[0]?.code,
  ).toBe('INVALID_OPTIONS');
  const state = { input: { text: '{"private":"sentinel"}' }, options: compact };
  const normal = encodeToolHash(dat02Tool, state);
  const optIn = encodeToolHash(dat02Tool, state, { includeInput: true });
  expect(normal.ok).toBe(true);
  expect(optIn.ok).toBe(true);
  if (normal.ok)
    expect(decodeToolHash(dat02Tool, normal.hash)).toEqual({
      ok: true,
      options: compact,
      input: undefined,
    });
  if (optIn.ok)
    expect(decodeToolHash(dat02Tool, optIn.hash)).toEqual({
      ok: true,
      ...state,
    });
  expect(
    run('{}', { ...compact, indent: 'bad' } as unknown as JsonOptions)
      .diagnostics[0]?.code,
  ).toBe('INVALID_OPTIONS');
});

describe('DAT-02 secret warning', () => {
  // Synthetic, unsigned token.
  const jwt = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJzeW50aGV0aWMifQ.';
  it.each([
    ['secret', 'secret'],
    ['token', 'token'],
    ['password', 'password'],
    ['Passwd', 'passwd'],
    ['api_key', 'api_key'],
    ['apikey', 'apikey'],
    ['apiKey', 'apikey'],
    ['X-API-Key', 'api-key'],
    ['Authorization', 'authorization'],
    ['private_key', 'private_key'],
    ['privateKey', 'privatekey'],
    ['client_secret', 'secret'],
    ['CLIENT_SECRET', 'secret'],
    ['access_token', 'token'],
    ['aws_secret_access_key', 'secret'],
  ])('flags the key %s', (key, word) =>
    expect(findSecretHints(JSON.stringify({ [key]: 'x' }))).toEqual({
      words: [word],
      jwt: false,
    }),
  );
  // Accepted false positives: see the guide.
  it.each(['token_count', 'max_tokens', 'tokenizer', 'secretName'])(
    'also flags the harmless-looking key %s',
    (key) =>
      expect(
        findSecretHints(JSON.stringify({ [key]: 3 }))?.words,
      ).toHaveLength(1),
  );
  it.each([
    dat02Tool.sample.input.text,
    '{"key":"a","public_key":"b","pass":1,"auth":"c","author":"d","photo_kenya":2}',
    '{"note":"reset your password","kind":"token","list":["secret"]}',
    '{"host":"www.example.com","version":"1.2.3","file":"eyJ.json"}',
    '"password"',
    '',
  ])('stays quiet for %j', (text) => expect(findSecretHints(text)).toBeNull());
  it('looks at any depth, through escapes and duplicate keys', () => {
    expect(findSecretHints('{"a":[{"b":{"password" : "x"}}]}')?.words).toEqual([
      'password',
    ]);
    expect(findSecretHints('{"pass\\u0077ord":"x"}')?.words).toEqual([
      'password',
    ]);
    expect(findSecretHints('{"a":{"token":"x"},"a":1}')?.words).toEqual([
      'token',
    ]);
    expect(findSecretHints('{"say \\"hi\\"":1,"secret":2}')?.words).toEqual([
      'secret',
    ]);
  });
  it('flags JWT-shaped values under any key, escaped or prefixed', () => {
    for (const text of [
      JSON.stringify({ value: jwt }),
      JSON.stringify([jwt + 'c2ln']),
      JSON.stringify({ header: 'Bearer ' + jwt }),
      JSON.stringify({ value: jwt }).replace('eyJ', '\\u0065yJ'),
      jwt,
    ])
      expect(findSecretHints(text), text).toEqual({ words: [], jwt: true });
  });
  it('still warns on text that does not parse, which a link would carry too', () => {
    expect(findSecretHints('{"password":"x",}')?.words).toEqual(['password']);
    expect(findSecretHints('{"token":"unterminated')?.words).toEqual(['token']);
    expect(findSecretHints('{"bad\\q_secret":1}')?.words).toEqual([
      'secret',
    ]);
  });
  it('reports each matched word once and never echoes the keys', () => {
    expect(
      findSecretHints(
        JSON.stringify([
          { ['x'.repeat(200) + 'Token']: 1 },
          { token: 2, db_password: 3 },
        ]),
      ),
    ).toEqual({ words: ['token', 'password'], jwt: false });
  });
  it('skips only text that is too long to ever be put in a link', () => {
    const head = '{"password":"x"}';
    const atLimit = head + ' '.repeat(SECRET_SCAN_LIMIT - head.length);
    expect(findSecretHints(atLimit)?.words).toEqual(['password']);
    expect(findSecretHints(atLimit + ' ')).toBeNull();
    expect(
      encodeToolHash(
        dat02Tool,
        { input: { text: atLimit + ' ' }, options: compact },
        { includeInput: true },
      ),
    ).toMatchObject({ ok: false, code: 'HASH_TOO_LARGE' });
  });
  it.each([
    ['escaped quotes', '"' + '\\"'.repeat(SECRET_SCAN_LIMIT / 2 - 1)],
    ['an escaped run after a key', '{"token":"' + '\\"'.repeat(SECRET_SCAN_LIMIT / 2 - 8)],
    ['a lone trailing backslash', '"' + 'a'.repeat(SECRET_SCAN_LIMIT - 2) + '\\'],
    ['bare quotes', '"'.repeat(SECRET_SCAN_LIMIT)],
    ['keys with wide gaps', '"a"     :'.repeat(SECRET_SCAN_LIMIT / 9)],
  ])('reads each character about once on %s', (_name, text) => {
    expect(text.length).toBeLessThanOrEqual(SECRET_SCAN_LIMIT);
    const steps = { count: 0 };
    scanStringTokens(text, steps);
    // The regex this replaced read about n²/4 characters on escaped quotes (n = 16 Ki).
    expect(steps.count).toBeLessThanOrEqual(text.length + 1);
    const started = performance.now();
    findSecretHints(text);
    expect(performance.now() - started).toBeLessThan(250);
  });
  it('finds the same strings as the JSON string grammar', () => {
    expect(scanStringTokens('{"a" : 1, "b\\"c": "d", "e"}')).toEqual([
      { token: '"a"', key: true },
      { token: '"b\\"c"', key: true },
      { token: '"d"', key: false },
      { token: '"e"', key: false },
    ]);
    expect(scanStringTokens('"ok" "open \\" still open')).toEqual([{ token: '"ok"', key: false }]);
    expect(scanStringTokens('no strings')).toEqual([]);
  });
});

describe('liveSized: formatting as you type stops above 64 KiB (#6)', () => {
  it('counts UTF-8 bytes, not characters', () => {
    expect(LIVE_MAX_BYTES).toBe(65536);
    expect(liveSized('')).toBe(true);
    expect(liveSized('a'.repeat(65536))).toBe(true);
    expect(liveSized('a'.repeat(65537))).toBe(false);
    // "é" is 2 bytes: 32768 of them is exactly 64 KiB, one more is over.
    expect(liveSized('é'.repeat(32768))).toBe(true);
    expect(liveSized('é'.repeat(32769))).toBe(false);
  });
});
