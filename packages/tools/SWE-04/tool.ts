import { z } from '@dataopskit/core/zod';
import type { ToolDef } from '@dataopskit/core';
import {
  MAX_COUNT,
  MAX_FILE_BYTES,
  MAX_TEXT_BYTES,
  runWorkbench,
  type Algorithm,
  type Deps,
  type Mode,
  type WorkbenchInput,
  type WorkbenchOptions,
  type WorkbenchOutput,
} from './logic.ts';

const MiB = 1024 * 1024;

/** The browser's Web Crypto: SubtleCrypto.digest, Crypto.getRandomValues and Crypto.randomUUID. */
export function browserDeps(): Deps {
  return {
    digest: (algorithm: Algorithm, data: Uint8Array) => crypto.subtle.digest(algorithm, data as Uint8Array<ArrayBuffer>),
    randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
    randomUUID: () => crypto.randomUUID(),
    now: () => Date.now(),
  };
}

export const DEFAULT_OPTIONS: WorkbenchOptions = {
  mode: 'hash',
  kind: 'uuid-v7',
  count: 5,
  letterCase: 'standard',
  hyphens: true,
};

/** The FIPS 180-4 "abc" example, with its published SHA-256 to compare against. */
export const HASH_SAMPLE: WorkbenchInput = {
  text: 'abc',
  expected: 'ba7816bf 8f01cfea 414140de 5dae2223 b00361a3 96177a9c b410ff61 f20015ad',
  id: '',
};

/** RFC 9562 Appendix A.6's example UUID version 7. */
export const INSPECT_SAMPLE_ID = '017F22E2-79B0-7CC3-98C4-DC0C0C07398F';

/** What "Try a sample" loads in each mode. */
export const MODE_SAMPLES: Readonly<Record<Mode, { input: WorkbenchInput; options: WorkbenchOptions }>> = {
  hash: { input: HASH_SAMPLE, options: DEFAULT_OPTIONS },
  generate: { input: { text: '', expected: '', id: '' }, options: { ...DEFAULT_OPTIONS, mode: 'generate' } },
  inspect: { input: { text: '', expected: '', id: INSPECT_SAMPLE_ID }, options: { ...DEFAULT_OPTIONS, mode: 'inspect' } },
};

export const swe04Tool: ToolDef<WorkbenchInput, WorkbenchOptions, WorkbenchOutput> = {
  id: 'SWE-04',
  slug: 'hash-uuid-workbench',
  name: 'Hash & UUID Workbench',
  summary:
    'Hash text or a file with SHA-1, SHA-256, SHA-384 or SHA-512, generate UUID v4, UUID v7 and ULID values, and decode the time inside a UUID or ULID.',
  keywords: [
    'sha256',
    'sha-256',
    'sha1',
    'sha512',
    'checksum',
    'hash',
    'uuid',
    'uuid v4',
    'uuid v7',
    'uuidv7',
    'guid',
    'ulid',
    'random id',
    'uuid timestamp',
    'sri',
  ],
  category: 'software',
  roles: ['S', 'D', 'P'],
  inputs: ['Text', 'File'],
  outputs: ['Text'],
  network: 'assets-only',
  shareInput: 'never',
  status: 'stable',
  inputSchema: z.object({ text: z.string(), expected: z.string(), id: z.string() }),
  optionsSchema: z.object({
    mode: z.enum(['hash', 'generate', 'inspect']),
    kind: z.enum(['uuid-v4', 'uuid-v7', 'ulid']),
    count: z.number(),
    letterCase: z.enum(['standard', 'lower', 'upper']),
    hyphens: z.boolean(),
  }),
  limits: {
    maxInputBytes: MAX_TEXT_BYTES,
    notes: [
      `SHA-1, SHA-256, SHA-384 and SHA-512 only, through the browser’s Web Crypto. No MD5: Web Crypto doesn’t offer it, and this tool doesn’t add a library for it.`,
      'SHA-1 is for checksums only. It is broken for security: a practical collision was published in 2017, and NIST is retiring it.',
      `Text is hashed as UTF-8, up to ${MAX_TEXT_BYTES / MiB} MiB; another encoding gives another hash. A file is read whole into memory, up to ${MAX_FILE_BYTES / MiB} MiB.`,
      `Up to ${MAX_COUNT.toLocaleString('en-US')} IDs at a time, from the browser’s secure random source. A v7 UUID or ULID made in the same millisecond as the one before it is that one plus one, so a batch sorts in order; separate batches carry no such promise.`,
      'Inspect reads the format only. It can’t tell whether an ID exists anywhere or who made it, and a timestamp is only as right as the clock that wrote it.',
      'Share links carry the settings only, never your text, file or IDs.',
    ],
  },
  sample: { label: 'FIPS 180-4 “abc”', input: HASH_SAMPLE, options: DEFAULT_OPTIONS },
  related: ['SWE-01', 'IDN-01', 'ORC-04'],
  async run(input, options) {
    return runWorkbench(input, options, browserDeps());
  },
};
