import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  transformText,
  MAX_INPUT_BYTES,
  type CodecInput,
  type CodecOptions,
  type CodecOutput,
} from './logic.ts';
export const swe01Tool: ToolDef<CodecInput, CodecOptions, CodecOutput> = {
  id: 'SWE-01',
  slug: 'base64-url-encoder',
  name: 'Base64 & URL Encoder / Decoder',
  summary:
    'Encode and strictly decode UTF-8 text as Base64, Base64URL, URL component or form data without uploading it.',
  keywords: ['base64', 'base 64', 'url encode', 'percent encoding', 'url decode', 'base64url', 'encoding', 'decode'],
  category: 'software',
  roles: ['S', 'D', 'P'],
  inputs: ['Text'],
  outputs: ['Text'],
  network: 'assets-only',
  shareInput: 'never',
  status: 'stable',
  inputSchema: z.object({ text: z.string() }),
  optionsSchema: z.object({
    direction: z.enum(['encode', 'decode']),
    variant: z.enum(['base64', 'base64url', 'url', 'form']),
    padding: z.boolean(),
    stripWhitespace: z.boolean(),
    rfc3986: z.boolean(),
  }),
  limits: {
    maxInputBytes: MAX_INPUT_BYTES,
    notes: [
      '2 MiB UTF-8 input and 6 MiB output. UTF-8 text only: invalid decoded bytes and unpaired UTF-16 surrogates are refused; a leading Unicode BOM is preserved. Empty text is valid.',
      'Standard Base64 requires canonical padding. Base64URL accepts padded or unpadded input and offers an encode-padding toggle. Nonzero unused trailing bits, wrong alphabets and impossible lengths are rejected.',
      'Optional whitespace stripping applies only to Base64 decoding and removes ASCII space, tab, CR, LF, form feed and vertical tab. Other whitespace is rejected.',
      'URL component mode encodes one component, not a complete URL. RFC 3986 mode also escapes ! apostrophe ( ) *. Form mode uses + for spaces and %2B for literal plus, for a single value rather than a whole query string.',
      'No encryption, signature verification, file decoding, network requests or input persistence. Share links carry codec options only, never input.',
    ],
  },
  sample: {
    label: 'Unicode text',
    input: { text: 'DataOpsKit 🌍 / 数据' },
    options: {
      direction: 'encode',
      variant: 'base64',
      padding: false,
      stripWhitespace: false,
      rfc3986: true,
    },
  },
  related: ['IDN-01', 'DAT-02', 'SWE-04'],
  async run(input, options) {
    return transformText(input, options);
  },
};
