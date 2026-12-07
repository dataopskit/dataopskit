import { expect, it } from 'vitest';
import { decodeToolHash, encodeToolHash, executeTool } from '@dataopskit/core';
import fixtures from './fixtures.json';
import {
  transformText,
  wellFormed,
  MAX_INPUT_BYTES,
  MAX_OUTPUT_BYTES,
  type CodecOptions,
} from './logic.ts';
import { swe01Tool } from './tool.ts';
const options: CodecOptions = {
  direction: 'encode',
  variant: 'base64',
  padding: false,
  stripWhitespace: false,
  rfc3986: true,
};
const run = (text: string, patch: Partial<CodecOptions> = {}) =>
  transformText({ text }, { ...options, ...patch });
const textOf = (text: string, patch: Partial<CodecOptions> = {}) => {
  const r = run(text, patch);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.ok ? r.output.text : '';
};
for (const f of fixtures)
  it('RFC/Unicode vector ' + JSON.stringify(f.plain), () => {
    expect(textOf(f.plain)).toBe(f.base64);
    expect(textOf(f.base64, { direction: 'decode' })).toBe(f.plain);
    const url = f.base64
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(textOf(f.plain, { variant: 'base64url' })).toBe(url);
    expect(textOf(url, { variant: 'base64url', direction: 'decode' })).toBe(
      f.plain,
    );
  });
it('preserves UTF-8 bytes, Unicode/BOM/NUL and round-trips all variants', () => {
  for (let i = 0; i < 25; i++) {
    const text = 'xé中文😀\ufeff\u0000 !~+/?'.repeat(i);
    for (const variant of ['base64', 'base64url', 'url', 'form'] as const) {
      const encoded = textOf(text, { variant });
      expect(textOf(encoded, { variant, direction: 'decode' })).toBe(text);
      if (variant === 'base64')
        expect(encoded).toBe(Buffer.from(text, 'utf8').toString('base64'));
      if (variant === 'form')
        expect(encoded).toBe(
          new URLSearchParams({ v: text }).toString().slice(2),
        );
      const r = run(text, { variant });
      if (r.ok) {
        expect(r.output.inputBytes).toBe(Buffer.byteLength(text));
        expect(r.output.outputBytes).toBe(Buffer.byteLength(encoded));
      }
    }
  }
});
it.each(['Z', 'A', 'AAAAA'])('rejects impossible length %s', (text) =>
  expect(
    run(text, { direction: 'decode', variant: 'base64url' }).diagnostics[0]
      ?.code,
  ).toBe('INVALID_BASE64_LENGTH'),
);
it.each(['Zg=', 'Zm8==', '=', '=='])(
  'rejects noncanonical padding %s',
  (text) =>
    expect(run(text, { direction: 'decode' }).diagnostics[0]?.code).toBe(
      'INVALID_BASE64_PADDING',
    ),
);
it.each(['Zh==', 'Zm9='])('rejects nonzero unused bits %s', (text) =>
  expect(run(text, { direction: 'decode' }).diagnostics[0]?.code).toBe(
    'NON_CANONICAL_BASE64',
  ),
);
it('enforces variant alphabets, padding and explicit ASCII whitespace handling', () => {
  expect(run('Zg', { direction: 'decode' }).diagnostics[0]?.code).toBe(
    'MISSING_BASE64_PADDING',
  );
  expect(textOf('Zg', { variant: 'base64url', direction: 'decode' })).toBe('f');
  expect(textOf('f', { variant: 'base64url', padding: true })).toBe('Zg==');
  expect(run('77-_', { direction: 'decode' }).diagnostics[0]?.code).toBe(
    'INVALID_BASE64',
  );
  expect(
    run('77+/', { direction: 'decode', variant: 'base64url' }).diagnostics[0]
      ?.code,
  ).toBe('INVALID_BASE64');
  expect(run(' Zm9v\n', { direction: 'decode' }).ok).toBe(false);
  expect(
    textOf(' \tZm9v\r\n\v\f', { direction: 'decode', stripWhitespace: true }),
  ).toBe('foo');
  expect(
    run('Zm9v\u00a0', { direction: 'decode', stripWhitespace: true }).ok,
  ).toBe(false);
  expect(run('Zg===', { direction: 'decode' }).ok).toBe(false);
});
it.each(['/w==', 'wK8=', '7aCA'])(
  'refuses invalid UTF-8 in Base64 %s',
  (text) =>
    expect(run(text, { direction: 'decode' }).diagnostics[0]?.code).toBe(
      'INVALID_UTF8',
    ),
);
it.each(['%', '%0', '%ZZ', 'ok%2x'])(
  'refuses malformed percent escape %s',
  (text) =>
    expect(
      run(text, { direction: 'decode', variant: 'url' }).diagnostics[0]?.code,
    ).toBe('INVALID_PERCENT_ENCODING'),
);
it.each(['%FF', '%C0%AF', '%ED%A0%80', '%F0%28%8C%28'])(
  'refuses invalid percent UTF-8 %s',
  (text) =>
    expect(
      run(text, { direction: 'decode', variant: 'form' }).diagnostics[0]?.code,
    ).toBe('INVALID_UTF8'),
);
it('separates URL component, RFC3986 and form semantics', () => {
  expect(textOf('a b+c', { variant: 'url' })).toBe('a%20b%2Bc');
  expect(textOf('a b+c', { variant: 'form' })).toBe('a+b%2Bc');
  expect(textOf('a+b%2Bc', { variant: 'form', direction: 'decode' })).toBe(
    'a b+c',
  );
  expect(textOf('a+b%2Bc', { variant: 'url', direction: 'decode' })).toBe(
    'a+b+c',
  );
  expect(textOf("!'()*~", { variant: 'url' })).toBe('%21%27%28%29%2A~');
  expect(textOf("!'()*~", { variant: 'url', rfc3986: false })).toBe("!'()*~");
  expect(textOf("!'()*~", { variant: 'form' })).toBe('%21%27%28%29*%7E');
  expect(textOf('%EF%BB%BF', { variant: 'url', direction: 'decode' })).toBe(
    '\ufeff',
  );
  expect(textOf('é%20😀', { variant: 'url', direction: 'decode' })).toBe(
    'é 😀',
  );
});
it.each(['\ud800', '\udc00', 'x\ud800y', '\ud800\ud800'])(
  'refuses unpaired surrogates %j',
  (text) => {
    expect(wellFormed(text)).toBe(false);
    expect(run(text).diagnostics[0]?.code).toBe('INVALID_UNICODE');
  },
);
it('bounds input/output bytes including exact worst-case percent expansion', () => {
  const r = run(' '.repeat(MAX_INPUT_BYTES), { variant: 'url' });
  expect(r.ok).toBe(true);
  if (r.ok) expect(r.output.outputBytes).toBe(MAX_OUTPUT_BYTES);
  expect(run('x'.repeat(MAX_INPUT_BYTES + 1)).diagnostics[0]?.code).toBe(
    'INPUT_LIMIT',
  );
  expect(run('😀'.repeat(MAX_INPUT_BYTES / 4 + 1)).diagnostics[0]?.code).toBe(
    'INPUT_LIMIT',
  );
});
it('validates options through the common contract', async () => {
  expect(
    (
      await executeTool(
        swe01Tool,
        { text: 'x' },
        { ...options, variant: 'bad' },
      )
    ).diagnostics[0]?.code,
  ).toBe('INVALID_OPTIONS');
});
it('never puts input in a link, and drops input from an older link', () => {
  const state = { input: { text: 'Basic dXNlcjpwYXNz' }, options };
  expect(
    encodeToolHash(swe01Tool, state, { includeInput: true }),
  ).toMatchObject({ ok: false, code: 'INPUT_SHARING_FORBIDDEN' });
  const normal = encodeToolHash(swe01Tool, state);
  expect(normal).toMatchObject({ ok: true, includesInput: false });
  // A link made while SWE-01 still offered the opt-in.
  const legacy = encodeToolHash(
    { ...swe01Tool, shareInput: 'opt-in' },
    state,
    { includeInput: true },
  );
  expect(legacy).toMatchObject({ ok: true, includesInput: true });
  for (const link of [normal, legacy]) {
    expect(link.ok).toBe(true);
    if (link.ok)
      expect(decodeToolHash(swe01Tool, link.hash)).toEqual({
        ok: true,
        options,
        input: undefined,
      });
  }
});
