import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  IDN01_MAX_DEPTH,
  IDN01_MAX_INPUT_BYTES,
  inspectJwt,
  type JwtInput,
  type JwtOptions,
  type JwtOutput,
} from './logic.ts';

function encodeSegment(obj: Record<string, unknown>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export const SYNTHETIC_SAMPLE_JWT = [
  encodeSegment({ alg: 'HS256', typ: 'JWT' }),
  encodeSegment({
    sub: 'synthetic-user-001',
    iss: 'https://example.invalid',
    aud: 'dataopskit-sample',
    role: 'data_engineer',
    iat: 1764720000,
    nbf: 1764720000,
    exp: 1893456000,
  }),
  'synthetic_placeholder_signature_not_verified',
].join('.');

export const idn01InputSchema = z.object({
  token: z
    .string()
    .max(IDN01_MAX_INPUT_BYTES, `Input exceeds the ${Math.round(IDN01_MAX_INPUT_BYTES / 1024)} KiB limit.`),
});

export const idn01OptionsSchema = z.object({
  nowEpochSeconds: z.number().finite().optional(),
});

/** One compact JWS/JWT and nothing else: base64url header (a JSON object), payload and signature. */
export const JWT_TEXT_PATTERN = '^eyJ[A-Za-z0-9_-]*\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]*$';

export const idn01Tool: ToolDef<JwtInput, JwtOptions, JwtOutput> = {
  id: 'IDN-01',
  slug: 'jwt-inspector',
  name: 'JWT Inspector',
  summary: 'Decode 3-part JWS/JWT headers, claims, and expiry timestamps locally in your browser. Decode only — no signature verification.',
  keywords: ['jwt decode', 'json web token', 'bearer token', 'oauth', 'oidc', 'id token', 'access token', 'claims'],
  category: 'identity',
  roles: ['D', 'P', 'S'],
  inputs: ['Text'],
  outputs: ['JSON'],
  // A text file holding one compact JWS/JWT: three base64url parts, the header a JSON object ("eyJ").
  detects: [{ textPattern: JWT_TEXT_PATTERN, label: 'JWT' }],
  network: 'assets-only',
  shareInput: 'never',
  status: 'stable',
  inputSchema: idn01InputSchema,
  optionsSchema: idn01OptionsSchema,
  limits: {
    maxInputBytes: IDN01_MAX_INPUT_BYTES,
    notes: [
      'Decoded only: cryptographic signature, issuer (iss), audience (aud), nonce, and authorization are NOT verified. Never treat decoded claims as trusted.',
      '3-part JWS/JWT tokens only, up to 128 KiB. Encrypted 5-part JWE tokens are rejected.',
      `The header and the claims can each nest up to ${IDN01_MAX_DEPTH} levels deep.`,
      'Privacy: share links never include a token, and tokens are never written to browser storage or logs.',
      'Use synthetic or redacted tokens whenever possible; browser-local processing does not override employer data policy.',
    ],
  },
  sample: {
    label: 'Synthetic sample JWT',
    input: { token: SYNTHETIC_SAMPLE_JWT },
    options: {},
  },
  related: ['SWE-01', 'DAT-02', 'ORC-04'],
  async run(input, options) {
    return inspectJwt(input, options);
  },
};

export default idn01Tool;
