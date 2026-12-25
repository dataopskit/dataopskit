import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import {
  ALGORITHMS,
  CROCKFORD,
  compareHash,
  encodeUlid,
  generateIds,
  hashBytes,
  hashText,
  inspectId,
  isoFromGregorianTicks,
  MAX_COUNT,
  MAX_FILE_BYTES,
  MAX_TEXT_BYTES,
  runWorkbench,
  toBase64,
  type Algorithm,
  type Deps,
  type DigestFn,
  type InspectOutput,
  withExpected,
} from './logic.ts';
import { DEFAULT_OPTIONS, HASH_SAMPLE, INSPECT_SAMPLE_ID, MODE_SAMPLES, swe04Tool } from './tool.ts';

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const vectors = JSON.parse(fixture('fips-180-4-vectors.json').toString()) as {
  vectors: { message: string; digests: Record<Algorithm, string> }[];
};
const rfcIds = JSON.parse(fixture('rfc-9562-examples.json').toString()) as {
  examples: { section: string; uuid: string; version: number; timestamp: string | null }[];
};

/** Node's Web Crypto, the same API the browser has. */
const digest: DigestFn = (algorithm, data) => crypto.subtle.digest(algorithm, data as Uint8Array<ArrayBuffer>);

/** A seeded byte source (xorshift32), so generated IDs repeat run to run. */
function seeded(seed = 0x2545f491) {
  let s = seed;
  return (n: number) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      out[i] = s & 0xff;
    }
    return out;
  };
}

function fakeDeps(times: number[] = [1645557742000], bytes = seeded()): Deps {
  let t = 0;
  const v4 = seeded(7);
  return {
    digest,
    randomBytes: bytes,
    randomUUID: () => {
      const b = v4(16);
      b[6] = (b[6]! & 0x0f) | 0x40;
      b[8] = (b[8]! & 0x3f) | 0x80;
      const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    },
    now: () => times[Math.min(t++, times.length - 1)]!,
  };
}

function ok<T>(r: { ok: true; output: T } | { ok: false; diagnostics: { code: string }[] }): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.diagnostics.map((d) => d.code).join(', ')}`);
  return r.output;
}

function code(r: { ok: boolean; diagnostics: { code: string }[] }): string | undefined {
  return r.ok ? undefined : r.diagnostics[0]?.code;
}

describe('hash: FIPS 180-4 known answers', () => {
  for (const v of vectors.vectors) {
    it(`hashes ${JSON.stringify(v.message)} with every algorithm`, async () => {
      const out = ok(await hashText(v.message, '', digest));
      expect(out.bytes).toBe(new TextEncoder().encode(v.message).length);
      for (const algorithm of ALGORITHMS) {
        expect(out.digests.find((d) => d.algorithm === algorithm)!.hex).toBe(v.digests[algorithm].replace(/\s/g, ''));
      }
    });
  }

  it('gives Base64 of the same bytes', async () => {
    const out = ok(await hashText('abc', '', digest));
    const sha256 = out.digests.find((d) => d.algorithm === 'SHA-256')!;
    expect(sha256.base64).toBe(Buffer.from(sha256.hex, 'hex').toString('base64'));
    expect(sha256.base64).toBe('ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=');
    for (const n of [0, 1, 2, 3, 4, 5, 20, 64]) {
      const bytes = seeded(n + 1)(n);
      expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    }
  });

  it('encodes text as UTF-8', async () => {
    const out = ok(await hashText('é😀', '', digest));
    expect(out.bytes).toBe(6);
    const { createHash } = await import('node:crypto');
    expect(out.digests[1]!.hex).toBe(createHash('sha256').update('é😀', 'utf8').digest('hex'));
  });

  it('refuses an unpaired surrogate rather than hashing U+FFFD', async () => {
    expect(code(await hashText('a\uD83D', '', digest))).toBe('UNPAIRED_SURROGATE');
    expect(code(await hashText('\uDE00b', '', digest))).toBe('UNPAIRED_SURROGATE');
    expect(code(await hashText('😀', '', digest))).toBeUndefined();
  });

  it('flags a trailing line break, the echo-versus-printf trap', async () => {
    expect(ok(await hashText('abc\n', '', digest)).endsWithNewline).toBe(true);
    expect(ok(await hashText('abc', '', digest)).endsWithNewline).toBe(false);
    expect(ok(await hashText('', '', digest)).endsWithNewline).toBe(false);
  });

  it('caps text and files', async () => {
    expect(code(await hashText('x'.repeat(MAX_TEXT_BYTES + 1), '', digest))).toBe('TEXT_TOO_LARGE');
    const calls: number[] = [];
    const counting: DigestFn = async (a, d) => {
      calls.push(d.length);
      return digest(a, d);
    };
    const big = { length: MAX_FILE_BYTES + 1 } as Uint8Array;
    expect(code(await hashBytes(big, '', counting, 'file'))).toBe('FILE_TOO_LARGE');
    expect(calls).toEqual([]);
  });

  it('hashes file bytes as they are, with no text decoding', async () => {
    const out = ok(await hashBytes(new Uint8Array(fixture('abc-newline.txt')), '', digest, 'file'));
    expect(out.source).toBe('file');
    expect(out.bytes).toBe(4);
    expect(out.endsWithNewline).toBe(true);
    expect(out.digests[1]!.hex).toBe('edeaaff3f1774ad2888673770c6d64097e391bc362d7d6fb34982ddf0efd18cb');
    const abc = ok(await hashBytes(new Uint8Array(fixture('abc.txt')), '', digest, 'file'));
    expect(abc.digests).toEqual(ok(await hashText('abc', '', digest)).digests);
    const bin = ok(await hashBytes(new Uint8Array([0xff, 0xfe, 0x00]), '', digest, 'file'));
    expect(bin.bytes).toBe(3);
  });
});

describe('hash: compare with an expected hash', () => {
  const digestsOf = async (text: string) => ok(await hashText(text, '', digest)).digests;

  it('ignores case and whitespace in hex', async () => {
    const d = await digestsOf('abc');
    expect(compareHash(HASH_SAMPLE.expected, d)).toEqual({ status: 'match', algorithm: 'SHA-256', format: 'hex', note: undefined });
    expect(compareHash('  A9993E36 4706816A\nBA3E2571 7850C26C 9CD0D89D ', d)).toMatchObject({ status: 'match', algorithm: 'SHA-1' });
    expect(compareHash('', d)).toEqual({ status: 'none' });
    expect(compareHash('   ', d)).toEqual({ status: 'none' });
  });

  it('picks the algorithm from the length and finds the first difference', async () => {
    const d = await digestsOf('abc');
    const wrong = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ae';
    expect(compareHash(wrong, d)).toMatchObject({ status: 'mismatch', algorithm: 'SHA-256', firstDifference: 64 });
    expect(compareHash(vectors.vectors[0]!.digests['SHA-512'], d)).toMatchObject({ status: 'match', algorithm: 'SHA-512' });
    expect(compareHash(vectors.vectors[0]!.digests['SHA-384'], d)).toMatchObject({ status: 'match', algorithm: 'SHA-384' });
  });

  it('reads Docker, SRI and sha256sum forms, and Base64', async () => {
    const d = await digestsOf('abc');
    expect(compareHash('sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', d)).toMatchObject({ status: 'match', algorithm: 'SHA-256', format: 'hex' });
    expect(compareHash('sha256-ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=', d)).toMatchObject({ status: 'match', algorithm: 'SHA-256', format: 'base64' });
    expect(compareHash('ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0', d)).toMatchObject({ status: 'match', format: 'base64' });
    expect(compareHash('ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa1=', d)).toMatchObject({ status: 'mismatch', format: 'base64', algorithm: 'SHA-256' });
    const line = compareHash('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  abc.txt', d);
    expect(line).toMatchObject({ status: 'match', algorithm: 'SHA-256' });
    expect(line.status === 'match' && line.note).toContain('first word');
  });

  it('never matches a hash whose label names another algorithm', async () => {
    const d = await digestsOf('abc');
    const labels = { 'SHA-1': 'sha1', 'SHA-256': 'sha256', 'SHA-384': 'SHA-384', 'SHA-512': 'Sha512' } as const;
    for (const { algorithm, hex, base64 } of d) {
      for (const [named, label] of Object.entries(labels)) {
        const status = named === algorithm ? 'match' : 'unknown-length';
        for (const text of [`${label}:${hex}`, `${label}=${hex.toUpperCase()}`, `${label}-${base64}`, `${label}:${hex}  abc.txt`]) {
          expect(compareHash(text, d), text).toMatchObject({ status });
        }
      }
    }
    const sha1 = compareHash(`sha256:${d[0]!.hex}`, d);
    expect(sha1.status === 'unknown-length' && sha1.message).toBe(
      'The label says SHA-256, which has 64 hex digits, but this hash has 40, the length of SHA-1. Nothing was compared. Check the label and the hash.',
    );
    const short = compareHash('sha256:abcdef', d);
    expect(short.status === 'unknown-length' && short.message).toContain('but this hash has 6. Nothing was compared.');
    expect(compareHash('sha256:', d).status).toBe('unreadable');
  });

  it('explains lengths it can’t check, including MD5', async () => {
    const d = await digestsOf('abc');
    const md5 = compareHash('900150983cd24fb0d6963f7d28e17f72', d);
    expect(md5.status).toBe('unknown-length');
    expect(md5.status === 'unknown-length' && md5.message).toContain('MD5');
    expect(compareHash('abcdef', d)).toMatchObject({ status: 'unknown-length' });
    expect(compareHash('not a hash!', d)).toMatchObject({ status: 'unreadable' });
  });
});

describe('hash: a new expected hash re-reads the stored digests (#154)', () => {
  /** Node's Web Crypto, counting each digest it computes. */
  function counting() {
    const calls: Algorithm[] = [];
    const fn: DigestFn = (algorithm, data) => {
      calls.push(algorithm);
      return digest(algorithm, data);
    };
    return { fn, calls };
  }
  const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

  it('hashes once, then follows each expected hash without hashing again', async () => {
    const d = counting();
    const out = ok(await hashBytes(new TextEncoder().encode('abc'), '', d.fn, 'file'));
    expect(d.calls).toEqual(ALGORITHMS);
    expect(out.comparison).toEqual({ status: 'none' });

    expect(withExpected(out, ABC_SHA256).comparison).toMatchObject({ status: 'match', algorithm: 'SHA-256', format: 'hex' });
    expect(withExpected(out, HASH_SAMPLE.expected).comparison).toMatchObject({ status: 'match', algorithm: 'SHA-256' });
    expect(withExpected(out, `sha256:${ABC_SHA256.toUpperCase()}`).comparison).toMatchObject({ status: 'match', algorithm: 'SHA-256' });
    expect(withExpected(out, `${ABC_SHA256}  abc.txt`).comparison).toMatchObject({ status: 'match', algorithm: 'SHA-256' });
    expect(withExpected(out, 'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=').comparison).toMatchObject({ status: 'match', format: 'base64' });
    expect(withExpected(out, ABC_SHA256.slice(0, 63) + 'e').comparison).toMatchObject({ status: 'mismatch', algorithm: 'SHA-256', firstDifference: 64 });
    expect(withExpected(out, '').comparison).toEqual({ status: 'none' });
    expect(d.calls).toHaveLength(ALGORITHMS.length);
  });

  it('keeps the digests and the rest of the result, and leaves the original alone', async () => {
    const out = ok(await hashText('abc\n', ABC_SHA256, digest));
    const next = withExpected(out, '');
    expect(next).toEqual({ ...out, comparison: { status: 'none' } });
    expect(next.digests).toBe(out.digests);
    expect(out.comparison).toMatchObject({ status: 'mismatch', algorithm: 'SHA-256' });
  });

  it('reports a well-formed hash of other data as a mismatch with the algorithm its length names', async () => {
    const out = ok(await hashText('abc', '', digest));
    const otherSha512 = ok(await hashText('abd', '', digest)).digests.find((x) => x.algorithm === 'SHA-512')!.hex;
    expect(withExpected(out, otherSha512).comparison).toMatchObject({ status: 'mismatch', algorithm: 'SHA-512' });
    expect(withExpected(out, '0'.repeat(40)).comparison).toMatchObject({ status: 'mismatch', algorithm: 'SHA-1', firstDifference: 1 });
    expect(withExpected(out, '900150983cd24fb0d6963f7d28e17f72').comparison).toMatchObject({ status: 'unknown-length' });
    expect(withExpected(out, 'not a hash!').comparison).toMatchObject({ status: 'unreadable' });
  });
});

describe('generate', () => {
  const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('builds UUID v7 per RFC 9562: time, version and variant bits', () => {
    const out = ok(generateIds({ kind: 'uuid-v7', count: 1, letterCase: 'standard', hyphens: true }, fakeDeps([1645557742000])));
    expect(out.ids[0]).toMatch(v7);
    expect(out.ids[0]!.startsWith('017f22e2-79b0-7')).toBe(true);
    const inspected = ok(inspectId(out.ids[0]!, 1645557742000));
    expect(inspected.version).toBe(7);
    expect(inspected.timestamp).toBe('2022-02-22T19:22:22.000Z');
  });

  it('makes v4 through randomUUID and formats case and hyphens', () => {
    const lower = ok(generateIds({ kind: 'uuid-v4', count: 3, letterCase: 'standard', hyphens: true }, fakeDeps()));
    for (const id of lower.ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const upper = ok(generateIds({ kind: 'uuid-v4', count: 3, letterCase: 'upper', hyphens: false }, fakeDeps()));
    expect(upper.ids).toEqual(lower.ids.map((id) => id.replace(/-/g, '').toUpperCase()));
    expect(upper.text).toBe(upper.ids.join('\n'));
  });

  it('builds ULIDs: 26 Crockford characters, uppercase unless asked', () => {
    const out = ok(generateIds({ kind: 'ulid', count: 2, letterCase: 'standard', hyphens: true }, fakeDeps([1469918176385])));
    for (const id of out.ids) {
      expect(id).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
      expect(id.slice(0, 10)).toBe('01ARYZ6S41');
    }
    const lower = ok(generateIds({ kind: 'ulid', count: 2, letterCase: 'lower', hyphens: true }, fakeDeps([1469918176385])));
    expect(lower.ids).toEqual(out.ids.map((s) => s.toLowerCase()));
  });

  it('keeps a batch unique and in order, even within one millisecond', () => {
    for (const kind of ['uuid-v7', 'ulid'] as const) {
      // Every ID in the same millisecond, then the clock steps back: order still holds.
      const times = [...Array(600).fill(1700000000000), ...Array(400).fill(1699999999000)];
      const out = ok(generateIds({ kind, count: MAX_COUNT, letterCase: 'standard', hyphens: true }, fakeDeps(times)));
      expect(new Set(out.ids).size).toBe(MAX_COUNT);
      expect([...out.ids].sort()).toEqual(out.ids);
      const stamps = out.ids.map((id) => ok(inspectId(id, 0)).timestamp!);
      expect(stamps.every((s, i) => i === 0 || s >= stamps[i - 1]!)).toBe(true);
    }
  });

  it('timestamps follow the clock across milliseconds', () => {
    const times = Array.from({ length: 50 }, (_, i) => 1700000000000 + Math.floor(i / 7));
    for (const kind of ['uuid-v7', 'ulid'] as const) {
      const out = ok(generateIds({ kind, count: 50, letterCase: 'standard', hyphens: true }, fakeDeps(times)));
      const ms = out.ids.map((id) => Number(ok(inspectId(id, 0)).fields.find((f) => f.key === 'unixMs')!.value));
      expect(ms).toEqual(times);
      expect([...out.ids].sort()).toEqual(out.ids);
    }
  });

  it('v4 batches are unique', () => {
    const real = { ...fakeDeps(), randomUUID: () => crypto.randomUUID() };
    const out = ok(generateIds({ kind: 'uuid-v4', count: MAX_COUNT, letterCase: 'standard', hyphens: true }, real));
    expect(new Set(out.ids).size).toBe(MAX_COUNT);
  });

  it('refuses a bad count, a clock out of range and random overflow', () => {
    for (const count of [0, -1, 1.5, MAX_COUNT + 1, Number.NaN]) {
      expect(code(generateIds({ kind: 'uuid-v7', count, letterCase: 'standard', hyphens: true }, fakeDeps()))).toBe('COUNT_OUT_OF_RANGE');
    }
    expect(code(generateIds({ kind: 'ulid', count: 1, letterCase: 'standard', hyphens: true }, fakeDeps([2 ** 48])))).toBe('CLOCK_OUT_OF_RANGE');
    const maxed = () => new Uint8Array(10).fill(0xff);
    expect(code(generateIds({ kind: 'ulid', count: 2, letterCase: 'standard', hyphens: true }, fakeDeps([1, 1], maxed)))).toBe('RANDOM_OVERFLOW');
    expect(code(generateIds({ kind: 'uuid-v7', count: 2, letterCase: 'standard', hyphens: true }, fakeDeps([1, 1], maxed)))).toBe('RANDOM_OVERFLOW');
    expect(code(generateIds({ kind: 'ulid', count: 1, letterCase: 'standard', hyphens: true }, fakeDeps([1], maxed)))).toBeUndefined();
  });
});

describe('inspect: RFC 9562 examples', () => {
  for (const ex of rfcIds.examples) {
    it(`decodes ${ex.section} (version ${ex.version})`, () => {
      const out = ok(inspectId(ex.uuid, Date.UTC(2026, 11, 9)));
      expect(out.format).toBe('uuid');
      expect(out.version).toBe(ex.version);
      expect(out.canonical).toBe(ex.uuid.toLowerCase());
      expect(out.timestamp).toBe(ex.timestamp);
      expect(out.fields.find((f) => f.key === 'variant')!.value).toMatch(/^10xx/);
    });
  }

  it('reads the v7 example’s Unix milliseconds', () => {
    const out = ok(inspectId(INSPECT_SAMPLE_ID, Date.UTC(2026, 11, 9)));
    expect(out.title).toBe('UUID version 7');
    expect(out.fields.find((f) => f.key === 'unixMs')!.value).toBe('1645557742000');
    expect(out.notes.join(' ')).toContain('Uppercase input');
  });

  it('decodes v1 clock sequence and node, and says whether the node can be a MAC address', () => {
    const v1 = ok(inspectId('C232AB00-9414-11EC-B3C8-9F6BDECED846', 0));
    expect(v1.fields.find((f) => f.key === 'clockSeq')!.value).toBe(String(0x33c8));
    expect(v1.fields.find((f) => f.key === 'node')!.value).toBe('9f:6b:de:ce:d8:46');
    expect(v1.notes.join(' ')).toContain('multicast bit is set');
    const mac = ok(inspectId('c232ab00-9414-11ec-b3c8-0c6bdeced846', 0));
    expect(mac.notes.join(' ')).toContain('MAC');
  });

  it('keeps 100-ns precision for Gregorian timestamps, before and after 1970', () => {
    expect(isoFromGregorianTicks(0x01b21dd213814000n + 1n).iso).toBe('1970-01-01T00:00:00.0000001Z');
    expect(isoFromGregorianTicks(0x01b21dd213814000n - 1n).iso).toBe('1969-12-31T23:59:59.9999999Z');
    expect(isoFromGregorianTicks(0n).iso).toBe('1582-10-15T00:00:00.0000000Z');
  });

  it('names Nil, Max and non-RFC variants', () => {
    expect(ok(inspectId('00000000-0000-0000-0000-000000000000', 0)).title).toBe('Nil UUID');
    expect(ok(inspectId('FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF', 0)).title).toBe('Max UUID');
    const ncs = ok(inspectId('919108f7-52d1-4320-1bac-f847db4148a8', 0));
    expect(ncs.version).toBeNull();
    expect(ncs.fields.find((f) => f.key === 'variant')!.value).toMatch(/^0xxx/);
    const ms = ok(inspectId('919108f7-52d1-4320-cbac-f847db4148a8', 0));
    expect(ms.fields.find((f) => f.key === 'variant')!.value).toMatch(/^110x/);
    const future = ok(inspectId('919108f7-52d1-4320-ebac-f847db4148a8', 0));
    expect(future.fields.find((f) => f.key === 'variant')!.value).toMatch(/^111x/);
  });

  it('accepts braces, urn:uuid: and no hyphens, and says so', () => {
    for (const form of ['{017f22e2-79b0-7cc3-98c4-dc0c0c07398f}', 'urn:uuid:017f22e2-79b0-7cc3-98c4-dc0c0c07398f', '017f22e279b07cc398c4dc0c0c07398f']) {
      const out = ok(inspectId(`  ${form}\n`, 0));
      expect(out.canonical).toBe('017f22e2-79b0-7cc3-98c4-dc0c0c07398f');
      expect(out.notes.length).toBeGreaterThan(0);
    }
  });

  it('flags a time in the future', () => {
    const out = ok(inspectId(INSPECT_SAMPLE_ID, Date.UTC(2020, 0, 1)));
    expect(out.notes.join(' ')).toContain('future');
  });

  it('diagnoses malformed UUIDs', () => {
    expect(code(inspectId('', 0))).toBe('EMPTY_INPUT');
    expect(code(inspectId('  \n', 0))).toBe('EMPTY_INPUT');
    expect(code(inspectId('017f22e2-79b0-7cc3-98c4-dc0c0c07398g', 0))).toBe('UUID_BAD_CHARACTER');
    expect(code(inspectId('017f22e279b0-7cc3-98c4-dc0c-0c07398f', 0))).toBe('UUID_BAD_HYPHENS');
    expect(code(inspectId('017f22e2-79b0-7cc3-98c4', 0))).toBe('UNKNOWN_FORMAT');
    expect(code(inspectId('x'.repeat(500), 0))).toBe('INPUT_TOO_LONG');
    const bad = inspectId('017f22e2-79b0-7cc3-98c4-dc0c0c07398g', 0);
    expect(!bad.ok && bad.diagnostics[0]!.message).toContain('Character 36');
  });
});

describe('inspect: ULID', () => {
  it('round-trips time and randomness', () => {
    const rand = 0x0123456789abcdef0123n;
    for (const ms of [0n, 1n, 1469918176385n, 1765238400000n, (1n << 48n) - 1n]) {
      const id = encodeUlid(ms, rand);
      expect(id).toHaveLength(26);
      const out = ok(inspectId(id, 0));
      expect(out.fields.find((f) => f.key === 'unixMs')!.value).toBe(ms.toString());
      expect(out.canonical).toBe(id);
      expect(encodeUlid(ms, rand).slice(10)).toBe(out.fields.find((f) => f.key === 'randomness')!.value);
    }
  });

  it('decodes the spec example’s time', () => {
    const out = ok(inspectId('01ARYZ6S41TSV4RRFFQ69G5FAV', 0));
    expect(out.title).toBe('ULID');
    expect(out.timestamp).toBe('2016-07-30T22:36:16.385Z');
  });

  it('reads the largest ULID, and refuses one past it', () => {
    const max = ok(inspectId('7ZZZZZZZZZZZZZZZZZZZZZZZZZ', 0));
    expect(max.fields.find((f) => f.key === 'unixMs')!.value).toBe(String(2 ** 48 - 1));
    expect(max.timestamp).toBe('+010889-08-02T05:31:50.655Z');
    expect(code(inspectId('8ZZZZZZZZZZZZZZZZZZZZZZZZZ', 0))).toBe('ULID_OVERFLOW');
  });

  it('accepts lowercase and says the canonical form is uppercase', () => {
    const out = ok(inspectId('01aryz6s41tsv4rrffq69g5fav', 0));
    expect(out.canonical).toBe('01ARYZ6S41TSV4RRFFQ69G5FAV');
    expect(out.notes.join(' ')).toContain('Lowercase');
  });

  it('names a bad character and doesn’t guess I, L, O or U', () => {
    for (const [id, pos] of [
      ['01ARYZ6S4ITSV4RRFFQ69G5FAV', 10],
      ['01ARYZ6S41TSV4RRFFQ69G5FAU', 26],
      ['O1ARYZ6S41TSV4RRFFQ69G5FAV', 1],
      ['01ARYZ6S41TSV4RRFFQ69G5F!V', 25],
    ] as const) {
      const r = inspectId(id, 0);
      expect(code(r)).toBe('ULID_BAD_CHARACTER');
      expect(!r.ok && r.diagnostics[0]!.message).toContain(`Character ${pos}`);
    }
    const o = inspectId('O1ARYZ6S41TSV4RRFFQ69G5FAV', 0);
    expect(!o.ok && o.diagnostics[0]!.message).toContain('O as 0');
  });

  it('uses the Crockford alphabet without I, L, O and U', () => {
    expect(CROCKFORD).toHaveLength(32);
    expect(CROCKFORD).not.toMatch(/[ILOU]/);
  });
});

describe('the tool', () => {
  it('runs each mode’s sample through the runner', async () => {
    const hash = ok(await executeTool(swe04Tool, swe04Tool.sample.input, swe04Tool.sample.options));
    expect(hash.mode === 'hash' && hash.hash.comparison).toMatchObject({ status: 'match', algorithm: 'SHA-256' });
    const gen = ok(await executeTool(swe04Tool, MODE_SAMPLES.generate.input, MODE_SAMPLES.generate.options));
    expect(gen.mode === 'generate' && gen.generate.ids).toHaveLength(DEFAULT_OPTIONS.count);
    const ins = ok(await executeTool(swe04Tool, MODE_SAMPLES.inspect.input, MODE_SAMPLES.inspect.options));
    expect(ins.mode === 'inspect' && (ins.inspect as InspectOutput).timestamp).toBe('2022-02-22T19:22:22.000Z');
  });

  it('routes each mode through runWorkbench with injected dependencies', async () => {
    const deps = fakeDeps([1645557742000]);
    const r = ok(await runWorkbench({ text: '', expected: '', id: '' }, { ...DEFAULT_OPTIONS, mode: 'generate', count: 1 }, deps));
    expect(r.mode === 'generate' && r.generate.ids[0]!.startsWith('017f22e2-79b0-7')).toBe(true);
    const bad = await runWorkbench({ text: '', expected: '', id: 'nope' }, { ...DEFAULT_OPTIONS, mode: 'inspect' }, deps);
    expect(code(bad)).toBe('UNKNOWN_FORMAT');
  });

  it('never shares input, and is honest about status', () => {
    expect(swe04Tool.shareInput).toBe('never');
    expect(swe04Tool.status).toBe('stable');
    expect(swe04Tool.category).toBe('software');
    expect(swe04Tool.limits.notes.join(' ')).toContain('No MD5');
  });
});
