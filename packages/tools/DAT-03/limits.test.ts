/**
 * Data Studio's size limits (issue #57): a cap per format, checked from the file's size and its
 * first and last bytes before anything else is read; Parquet's uncompressed-data limit from its
 * footer; and readable diagnostics when a browser runs out of memory anyway.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { checkDecoded } from './csv.ts';
import {
  CSV_BUFFER_BYTES,
  engineDiagnostic,
  readingDiagnostic,
  FILE_LIMITS,
  fileLimitDiagnostic,
  formatLimit,
  formatSize,
  importFile,
  MAX_FILE_BYTES,
  MAX_RECORD_BYTES,
  PARQUET_DATA_LIMIT,
  prepareImport,
  SAMPLE_BYTES,
  scanFailure,
  STUDIO_SIZE_LIMITS,
  type InputFile,
} from './logic.ts';
import { answerScan, scanInProcess, type ScanRequest, type Scanner } from './scan.ts';
import { fixtureBytes } from './test-support.ts';
import { DAT03_LIMITS, DATA_FILE_DETECTS } from './tool.ts';
import { DAT01_LIMITS } from '../DAT-01/tool.ts';
import { SQL07_LIMITS } from '../SQL-07/tool.ts';
import { SQL04_LIMITS } from '../SQL-04/tool.ts';
import { DAT12_LIMITS } from '../DAT-12/tool.ts';
import { DAT04_LIMITS } from '../DAT-04/tool.ts';

const MiB = 1024 * 1024;
const enc = new TextEncoder();

/**
 * A File of any size that allocates only what is read: `head` at the start, `tail` at the end,
 * spaces between. Records every range read; reading it whole throws.
 */
function lazyFile(name: string, size: number, head: Uint8Array, tail = new Uint8Array(0)) {
  const reads: Array<[number, number]> = [];
  const file = {
    name,
    size,
    type: '',
    slice(start = 0, end = size) {
      reads.push([start, end]);
      const bytes = new Uint8Array(Math.max(0, Math.min(end, size) - start));
      for (let i = 0; i < bytes.length; i += 1) {
        const at = start + i;
        bytes[i] = at < head.length ? head[at]! : at >= size - tail.length ? tail[at - (size - tail.length)]! : 0x20;
      }
      return new Blob([bytes]);
    },
    arrayBuffer() {
      throw new Error('The whole file was read.');
    },
  } as unknown as File;
  return { file, reads };
}

const PAR1 = enc.encode('PAR1');
/** A scanner that fails the test if it is called. */
const noScan: Scanner = async () => {
  throw new Error('The file was scanned.');
};

describe('the caps (issue #57)', () => {
  it('are ordered, and CSV and JSON stay below the longest string Chrome can decode', () => {
    expect(MAX_FILE_BYTES).toBe(Math.max(FILE_LIMITS.Parquet, FILE_LIMITS.CSV, FILE_LIMITS.JSON));
    // V8's longest string is 2^29 - 24 characters; past it Chrome's TextDecoder returns "" (measured).
    expect(FILE_LIMITS.CSV).toBeLessThan(2 ** 29 - 24);
    expect(FILE_LIMITS.JSON).toBeLessThan(2 ** 29 - 24);
    expect(PARQUET_DATA_LIMIT).toBeLessThanOrEqual(FILE_LIMITS.Parquet);
    // DuckDB requires its CSV buffer to hold the longest line.
    expect(CSV_BUFFER_BYTES).toBeGreaterThan(MAX_RECORD_BYTES + 1);
  });

  it('formats sizes and limits for people', () => {
    expect(formatSize(612.34 * MiB)).toBe('612.3 MiB');
    expect(formatSize(1.5 * 1024 * MiB)).toBe('1.5 GiB');
    expect(formatLimit(1024 * MiB)).toBe('1 GiB');
    expect(formatLimit(448 * MiB)).toBe('448 MiB');
    expect(formatLimit(2048)).toBe('2 KiB');
    expect(formatLimit(10)).toBe('10 bytes');
  });

  it('names the format, the size and every limit when it refuses a file', () => {
    const message = fileLimitDiagnostic(FILE_LIMITS.CSV + 10 * MiB, 'CSV').message;
    expect(message).toContain(`The file is ${formatSize(FILE_LIMITS.CSV + 10 * MiB)}.`);
    expect(message).toContain(`CSV files over ${formatLimit(FILE_LIMITS.CSV)} are not read`);
    expect(message).toContain(`Parquet up to ${formatLimit(FILE_LIMITS.Parquet)}`);
    expect(fileLimitDiagnostic(1, 'JSON').message).toContain('JSON and NDJSON files over');
    expect(fileLimitDiagnostic(MAX_FILE_BYTES + 1)).toMatchObject({ level: 'error', code: 'FILE_LIMIT' });
  });

  it('gives each detection rule its format\'s limit, for the home page', () => {
    expect(DATA_FILE_DETECTS.map((m) => [m.magic ?? m.extensions ?? 'json', m.maxInputBytes])).toEqual([
      [['PAR1'], FILE_LIMITS.Parquet],
      [['.csv', '.tsv'], FILE_LIMITS.CSV],
      [['.json', '.ndjson', '.jsonl'], FILE_LIMITS.JSON],
      ['json', FILE_LIMITS.JSON],
    ]);
  });

  it('states the limits in every Data Studio tool, and each spec quotes them verbatim', () => {
    const tools = { 'DAT-03': DAT03_LIMITS, 'DAT-01': DAT01_LIMITS, 'SQL-07': SQL07_LIMITS, 'SQL-04': SQL04_LIMITS, 'DAT-12': DAT12_LIMITS, 'DAT-04': DAT04_LIMITS };
    for (const [id, notes] of Object.entries(tools)) {
      expect(notes.some((note) => note.includes(STUDIO_SIZE_LIMITS)), id).toBe(true);
      const spec = readFileSync(new URL(`../${id}/spec.md`, import.meta.url), 'utf8');
      for (const note of notes) expect(spec, `${id} spec.md`).toContain(note);
    }
  });
});

describe('prepareImport reads no more than it needs (issue #57)', () => {
  it('refuses a file over every limit from its size alone, reading nothing', async () => {
    const { file, reads } = lazyFile('huge.parquet', MAX_FILE_BYTES + 1, PAR1, PAR1);
    const outcome = await prepareImport({ name: file.name, file }, {}, noScan);
    expect(outcome).toMatchObject({ ok: false, diagnostics: [{ code: 'FILE_LIMIT' }] });
    expect(reads).toEqual([]);
  });

  it('refuses a CSV or JSON file over its own limit from the first and last bytes only', async () => {
    const cases: Array<[string, Uint8Array, number, string]> = [
      ['big.csv', enc.encode('a,b\n1,2\n'), FILE_LIMITS.CSV + 1, 'CSV files over'],
      ['big.tsv', enc.encode('a\tb\n'), FILE_LIMITS.CSV + 1, 'CSV files over'],
      ['big.ndjson', enc.encode('{"a":1}\n'), FILE_LIMITS.JSON + 1, 'JSON and NDJSON files over'],
      ['export', enc.encode('[{"a":1}'), FILE_LIMITS.JSON + 1, 'JSON and NDJSON files over'],
    ];
    for (const [name, head, size, wording] of cases) {
      if (size > MAX_FILE_BYTES) continue; // a format whose cap is the largest is covered above
      const { file, reads } = lazyFile(name, size, head);
      const outcome = await prepareImport({ name, file }, {}, noScan);
      expect(outcome.ok, name).toBe(false);
      if (!outcome.ok) {
        expect(outcome.diagnostics.map((d) => d.code), name).toEqual(['FILE_LIMIT']);
        expect(outcome.diagnostics[0]!.message, name).toContain(wording);
      }
      expect(reads.reduce((n, [a, b]) => n + (b - a), 0), name).toBeLessThanOrEqual(SAMPLE_BYTES + 4);
    }
  });

  it('lets a Parquet file larger than the text limits through, without reading it', async () => {
    const size = Math.min(FILE_LIMITS.Parquet, Math.max(FILE_LIMITS.CSV, FILE_LIMITS.JSON) + 1);
    const { file, reads } = lazyFile('big.parquet', size, PAR1, PAR1);
    const outcome = await prepareImport({ name: file.name, file }, {}, noScan);
    expect(outcome).toMatchObject({ ok: true, prepared: { kind: 'Parquet' } });
    expect(reads).toEqual([
      [0, SAMPLE_BYTES],
      [size - 4, size],
    ]);
  });

  it('still finds a truncated Parquet file from its last bytes', async () => {
    const { file } = lazyFile('cut.parquet', 5 * MiB, PAR1);
    const outcome = await prepareImport({ name: file.name, file }, {}, noScan);
    expect(outcome).toMatchObject({ ok: false, diagnostics: [{ code: 'INVALID_FORMAT' }] });
  });

  it('hands the scan the File itself, not a copy of its bytes', async () => {
    const text = 'a,b\n1,2\n';
    const file = new File([text], 'a.csv');
    const seen: ScanRequest[] = [];
    const spy: Scanner = async (request, signal) => {
      seen.push(request);
      return scanInProcess(request, signal);
    };
    const outcome = await prepareImport({ name: file.name, file }, {}, spy);
    expect(outcome).toMatchObject({ ok: true, prepared: { kind: 'CSV', expectedRows: 1 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.file).toBe(file);
    expect(seen[0]!.bytes).toBeUndefined();
  });

  it('reports a file the browser can no longer read', async () => {
    const file = { name: 'gone.csv', size: 10, slice: () => ({ arrayBuffer: () => Promise.reject(new Error('NotReadableError: the file changed')) }) } as unknown as File;
    const outcome = await prepareImport({ name: file.name, file }, {}, noScan);
    expect(outcome).toMatchObject({ ok: false, diagnostics: [{ code: 'ENGINE_ERROR', message: expect.stringContaining('could not read the file') }] });
  });
});

describe('running out of memory is reported, not mistaken for a bad file (issue #57)', () => {
  it('treats text shorter than its bytes allow as a memory failure', () => {
    expect(checkDecoded('abc', 3)).toBe('abc');
    expect(checkDecoded('\u{1F600}', 4)).toBe('\u{1F600}'); // 4 bytes, 2 code units
    expect(checkDecoded('', 3)).toBe(''); // a byte order mark alone, dropped by the decoder
    // Chrome returns "" for text past V8's longest string instead of throwing.
    expect(() => checkDecoded('', 600 * MiB)).toThrow(RangeError);
  });

  it('answers a memory failure in the scan as one, and other failures as messages', async () => {
    const allocation = { kind: 'CSV', file: { arrayBuffer: () => Promise.reject(new RangeError('Array buffer allocation failed')) } } as unknown as ScanRequest;
    expect(await answerScan(allocation)).toEqual({ ok: false, message: 'Array buffer allocation failed', memory: true });
    expect(await answerScan({ kind: 'CSV' } as unknown as ScanRequest)).toEqual({ ok: false, message: 'The file check was given no file.' });
    await expect(scanInProcess(allocation)).rejects.toMatchObject({ code: 'MEMORY_LIMIT' });
  });

  it('maps scan failures to diagnostics', () => {
    const memory = scanFailure(Object.assign(new Error('Invalid string length'), { code: 'MEMORY_LIMIT' }), 450 * MiB);
    expect(memory).toMatchObject({ level: 'error', code: 'MEMORY_LIMIT' });
    expect(memory.message).toContain('ran out of memory checking the 450.0 MiB file');
    expect(scanFailure(Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' }), 1)).toMatchObject({ code: 'CANCELLED' });
    expect(scanFailure(new Error('boom'), 1)).toMatchObject({ code: 'ENGINE_ERROR', message: 'The file check stopped: boom' });
  });

  it('maps engine failures to diagnostics', () => {
    const engineFailed = (message: string) => Object.assign(new Error(message), { code: 'ENGINE_FAILED' });
    const queryFailed = (message: string) => Object.assign(new Error(message), { code: 'QUERY_FAILED' });
    expect(engineDiagnostic(queryFailed('Out of Memory Error: could not allocate block of size 32.0 MiB'), 'Reading the file')).toMatchObject({ code: 'MEMORY_LIMIT' });
    const crashed = engineDiagnostic(engineFailed('DuckDB worker stopped: RuntimeError: Aborted(OOM)'), 'Reading the file');
    expect(crashed.code).toBe('MEMORY_LIMIT');
    expect(crashed.message).toContain('this browser ran out of memory');
    expect(engineDiagnostic(engineFailed('DuckDB worker stopped: worker error'), 'Reading the file')).toMatchObject({ code: 'ENGINE_ERROR' });
    // Once the file is open, a query that fails is not the file's fault.
    const query = queryFailed('Binder Error: No function matches');
    expect(engineDiagnostic(query, 'The comparison')).toEqual({ level: 'error', code: 'ENGINE_ERROR', message: 'The comparison failed: Binder Error: No function matches' });
    expect(readingDiagnostic(query)).toEqual({ level: 'error', code: 'INVALID_FORMAT', message: 'Reading the file failed: Binder Error: No function matches' });
    expect(readingDiagnostic(engineFailed('DuckDB worker stopped: worker error'))).toMatchObject({ code: 'ENGINE_ERROR' });
    expect(readingDiagnostic(queryFailed('Out of Memory Error: x'))).toMatchObject({ code: 'MEMORY_LIMIT' });
    // DuckDB names the record on its first line and the limit later; the record's text is never shown.
    const longLine = engineDiagnostic(queryFailed('Invalid Input Error: CSV Error on Line: 2\nOriginal Line: 1,"xxxx"\nMaximum line size of 26214401 bytes exceeded.'), 'Reading the file');
    expect(longLine).toEqual({
      level: 'error',
      code: 'INVALID_FORMAT',
      message: `Reading the file failed: one record is longer than ${formatLimit(MAX_RECORD_BYTES)}, the most the engine reads as a single line or object.`,
    });
  });
});

describe('importing large files in the engine (issue #57)', () => {
  let engine: NodeDuckDBEngine;
  beforeAll(async () => {
    engine = new NodeDuckDBEngine();
    await engine.ready();
  }, 60_000);
  afterAll(async () => {
    await engine.close();
  });

  const strip = (o: Awaited<ReturnType<typeof importFile>>) =>
    o.ok ? { ...o.table, file: o.table.file.name, source: o.table.source.replaceAll(o.table.file.path, '<path>') } : o;

  it('imports a File exactly as it imports the same bytes', async () => {
    for (const name of ['types.csv', 'events.ndjson', 'orders-zstd.parquet']) {
      const bytes = fixtureBytes(name);
      const fromBytes = await importFile(engine, { name, bytes });
      const fromFile = await importFile(engine, { name, file: new File([bytes as BlobPart], name) } satisfies InputFile);
      expect(fromFile.ok, name).toBe(true);
      expect(strip(fromFile), name).toEqual(strip(fromBytes));
    }
  });

  it('refuses Parquet holding more data than the limit, from its footer, and forgets the file', async () => {
    const before = engine.listFiles().length;
    const outcome = await importFile(engine, { name: 'orders.parquet', bytes: fixtureBytes('orders-zstd.parquet') }, { parquetDataLimit: 64 });
    expect(outcome).toMatchObject({ ok: false, diagnostics: [{ code: 'FILE_LIMIT' }] });
    if (!outcome.ok) expect(outcome.diagnostics[0]!.message).toMatch(/^The file holds .* of data once uncompressed\. The file tools read Parquet files holding up to 64 bytes/);
    expect(engine.listFiles().length).toBe(before);
  });

  it('refuses a CSV record longer than the engine reads, without echoing it', async () => {
    const long = 'x'.repeat(MAX_RECORD_BYTES + 16);
    const outcome = await importFile(engine, { name: 'long.csv', bytes: enc.encode(`a,b\n1,"${long}"\n2,y\n`) });
    expect(outcome).toMatchObject({ ok: false, diagnostics: [{ code: 'INVALID_FORMAT' }] });
    if (!outcome.ok) {
      expect(outcome.diagnostics[0]!.message).toContain(`longer than ${formatLimit(MAX_RECORD_BYTES)}`);
      expect(outcome.diagnostics[0]!.message).not.toContain('xxxx');
    }
  }, 60_000);
});
