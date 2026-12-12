import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { QueryEngine } from '@dataopskit/core';
import { NodeDuckDBEngine } from '@dataopskit/engines/node';
import { scanCsv } from './csv.ts';
import { exactInDouble, scanJson } from './json.ts';
import { importFile, MAX_FILE_BYTES, prepareImport, type InputFile } from './logic.ts';
import { answerScan, scanBytes, scanInProcess, type ScanRequest, type ScanResult, type Scanner } from './scan.ts';
import { fixtureBytes, fixtureNames } from './test-support.ts';

const enc = new TextEncoder();
const file = (name: string, text: string): InputFile => ({ name, bytes: enc.encode(text) });

/** Fails the test if the engine is touched: prepareImport must decide without it. */
const untouchable = new Proxy({} as QueryEngine, {
  get(_target, key) {
    throw new Error(`engine.${String(key)} used`);
  },
});

describe('scan (issue #89)', () => {
  it('scanBytes is scanCsv / scanJson, as plain data that survives a structured clone', () => {
    for (const name of fixtureNames().filter((n) => !n.endsWith('.parquet'))) {
      const bytes = fixtureBytes(name);
      const kind = name.endsWith('.json') || name.endsWith('.ndjson') ? 'JSON' : 'CSV';
      const result = scanBytes({ kind, bytes } as ScanRequest);
      expect(result).toEqual({ kind, scan: kind === 'CSV' ? scanCsv(bytes) : scanJson(bytes) });
      expect(structuredClone(result)).toEqual(result);
    }
  });

  it('passes an explicit delimiter through', () => {
    const bytes = enc.encode('a;b\n1;2\n');
    expect(scanBytes({ kind: 'CSV', bytes, delimiter: ',' })).toEqual({ kind: 'CSV', scan: scanCsv(bytes, { delimiter: ',' }) });
  });

  it('answerScan reports a throw as a message instead of crashing the worker', async () => {
    expect(await answerScan({ kind: 'CSV', bytes: enc.encode('a\n1\n') })).toMatchObject({ ok: true, result: { kind: 'CSV' } });
    expect(await answerScan({ kind: 'CSV', bytes: null } as unknown as ScanRequest)).toMatchObject({ ok: false, message: expect.any(String) });
  });

  it('answerScan reads a File itself, with the same result as its bytes (issue #57)', async () => {
    const bytes = enc.encode('a;b\n1;2\n');
    expect(await answerScan({ kind: 'CSV', file: new File([bytes], 'a.csv'), delimiter: ';' })).toEqual({
      ok: true,
      result: scanBytes({ kind: 'CSV', bytes, delimiter: ';' }),
    });
  });
});

describe('prepareImport: checks before the engine (issue #89)', () => {
  it('refuses empty, oversized, compressed, unsupported and malformed files without an engine', async () => {
    const cases: Array<[InputFile, string]> = [
      [file('empty.csv', ''), 'INVALID_FORMAT'],
      [file('empty.json', ''), 'INVALID_FORMAT'],
      [file('empty.parquet', ''), 'INVALID_FORMAT'],
      // Refused from its size alone, so a File that is only a size will do.
      [{ name: 'big.csv', file: { size: MAX_FILE_BYTES + 1 } as File }, 'FILE_LIMIT'],
      [{ name: 'data.csv.gz', bytes: new Uint8Array([0x1f, 0x8b, 8, 0]) }, 'INVALID_FORMAT'],
      [file('book.xlsx', 'PK'), 'READER_UNAVAILABLE'],
      [file('rows.avro', 'Obj'), 'READER_UNAVAILABLE'],
      [{ name: 'cut.parquet', bytes: new Uint8Array([0x50, 0x41, 0x52, 0x31, 1, 2, 3]) }, 'INVALID_FORMAT'],
      [file('ragged.csv', 'a,b\n1,2\n3\n'), 'RAGGED_ROW'],
      [file('bad.json', '[{"a":1},'), 'INVALID_FORMAT'],
    ];
    for (const [input, code] of cases) {
      const outcome = await prepareImport(input);
      expect(outcome.ok, input.name).toBe(false);
      if (!outcome.ok) expect(outcome.diagnostics.map((d) => d.code), input.name).toEqual([code]);
      // importFile reports exactly the same, and never touches the engine either.
      expect(await importFile(untouchable, input)).toEqual(outcome);
    }
  });

  it('uses the scanner it is given, with the import options, and only for CSV and JSON', async () => {
    const seen: ScanRequest[] = [];
    const spy: Scanner = async (request, signal) => {
      seen.push(request);
      return scanInProcess(request, signal);
    };
    await prepareImport(file('a.csv', 'x;y\n1;2\n'), { delimiter: ';' }, spy);
    await prepareImport(file('a.json', '[{"x":1}]'), {}, spy);
    await prepareImport({ name: 'a.parquet', bytes: fixtureBytes('orders-snappy.parquet') }, {}, spy);
    expect(seen.map((r) => [r.kind, 'delimiter' in r ? r.delimiter : undefined])).toEqual([
      ['CSV', ';'],
      ['JSON', undefined],
    ]);
  });

  it('rejects when the scanner fails, and when it answers for the wrong format', async () => {
    const broken: Scanner = async () => {
      throw Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' });
    };
    await expect(prepareImport(file('a.csv', 'x\n1\n'), {}, broken)).rejects.toMatchObject({ code: 'CANCELLED' });
    const confused: Scanner = async (): Promise<ScanResult> => scanBytes({ kind: 'JSON', bytes: enc.encode('[]') });
    await expect(prepareImport(file('a.csv', 'x\n1\n'), {}, confused)).rejects.toThrow(/wrong format/);
  });

  it('keeps the type override checks and notes', async () => {
    const input = file('t.csv', 'n,n\n1,2\n');
    const bad = await prepareImport(input, { columnTypes: { n: 'DATE' } });
    expect(bad).toMatchObject({ ok: false, diagnostics: [{ code: 'INCOMPATIBLE_TYPES' }] });
    const good = await prepareImport(input, { columnTypes: { n: 'VARCHAR' } });
    expect(good.ok && good.prepared.notes.map((d) => d.code)).toEqual(['TYPE_OVERRIDE', 'HEADER_RENAMED']);
  });
});

describe('importFile with a prepared import', () => {
  let engine: NodeDuckDBEngine;
  beforeAll(async () => {
    engine = new NodeDuckDBEngine();
    await engine.ready();
  }, 60_000);
  afterAll(async () => {
    await engine.close();
  });

  it('gives the same table as importing in one step, for every fixture', async () => {
    for (const name of fixtureNames()) {
      const input = { name, bytes: fixtureBytes(name) };
      const direct = await importFile(engine, input);
      const checked = await prepareImport(input);
      const staged = checked.ok ? await importFile(engine, input, { prepared: checked.prepared }) : checked;
      // The registered path differs per import (/user/f1.csv, /user/f2.csv); nothing else may.
      const strip = (o: typeof direct) =>
        o.ok ? { ...o.table, file: o.table.file.name, source: o.table.source.replaceAll(o.table.file.path, '<path>') } : o;
      expect(strip(staged), name).toEqual(strip(direct));
    }
  });

  it('can import the same prepared file twice without the notes piling up', async () => {
    const input = file('blank.csv', 'a,b\n1,2\n\n3,4\n');
    const checked = await prepareImport(input);
    if (!checked.ok) throw new Error('prepare failed');
    const first = await importFile(engine, input, { prepared: checked.prepared });
    const second = await importFile(engine, input, { prepared: checked.prepared });
    expect(first.ok && first.table.diagnostics.map((d) => d.code)).toEqual(['BLANK_LINES_SKIPPED']);
    expect(second.ok && second.table.diagnostics.map((d) => d.code)).toEqual(['BLANK_LINES_SKIPPED']);
  });
});

describe('JSON numbers DOUBLE would round', () => {
  const scan = (text: string) => {
    const result = scanJson(enc.encode(text));
    if (!result.ok) throw new Error(result.message);
    return result;
  };
  const types = (text: string) => scan(text).columns.map((c) => (c.type.kind === 'scalar' ? c.type.name : c.type.kind));

  it('tells a rounded number from a long one that survives', () => {
    const kept = [
      '0.1', '12.50', '100.0', '1e5', '1E-7', '0.00000000000000000', '0.10000000000000000000',
      // What JavaScript, Python and C (%.17g) write for a double.
      '3.141592653589793', '0.30000000000000004', '0.10000000000000001', '1.7976931348623157e308',
      '9007199254740992', '9007199254740994', '10000000000000000000', '1e-310', '5e-324',
    ];
    const rounded = [
      '9007199254740993', '-9007199254740993', '10000000000000000003', '1234567890123456.78', '1.234567890123456789',
      '0.1234567890123456789', '123456789012345678e3', '1.2345e-320', `0.${'1'.repeat(120)}`,
    ];
    expect(kept.filter((n) => !exactInDouble(n))).toEqual([]);
    expect(rounded.filter((n) => exactInDouble(n))).toEqual([]);
  });

  it('sizes whole numbers: 64 bits, then 38 digits, then text', () => {
    const nines = '9'.repeat(38);
    expect(types('[{"a":9223372036854775807,"b":9223372036854775808,"c":-9223372036854775809}]')).toEqual(['BIGINT', 'HUGEINT', 'HUGEINT']);
    expect(types(`[{"a":${nines},"b":-${nines},"c":1${nines}}]`)).toEqual(['HUGEINT', 'HUGEINT', 'VARCHAR']);
    // The widest value decides, in either order, and NULLs and absent fields don't.
    expect(types('[{"a":7},{"a":10000000000000000003},{"a":null},{}]')).toEqual(['HUGEINT']);
    expect(types('[{"a":10000000000000000003},{"a":7}]')).toEqual(['HUGEINT']);
    expect(scan('[{"a":10000000000000000003},{"a":7}]')).toMatchObject({ outOfRange: [], rounded: [] });
    expect(scan(`[{"a":1},{"a":1${nines}}]`).outOfRange).toEqual([{ path: 'a', value: `1${nines}`, kind: 'wide' }]);
  });

  it('reports a whole number only once a fraction makes its column DOUBLE, in either order', () => {
    const big = '{"v":9007199254740993}';
    for (const text of [`[${big},{"v":1.25}]`, `[{"v":1.25},${big}]`, `${big}\n{"v":1}\n{"v":1.25}\n`]) {
      expect(types(text)).toEqual(['DOUBLE']);
      expect(scan(text).rounded).toEqual([{ path: 'v', value: '9007199254740993' }]);
    }
    expect(scan(`[${big},{"v":1}]`).rounded).toEqual([]);
    expect(scan('[{"v":9007199254740992},{"v":1.25}]').rounded).toEqual([]);
  });

  it('names nested positions, and the first rounded number of each', () => {
    const result = scan('[{"s":{"x":[1.5,1234567890123456.78,1.234567890123456789]},"n":0.5},{"s":{"y":0.1234567890123456789}}]');
    expect(result.rounded).toEqual([
      { path: 's.x[]', value: '1234567890123456.78' },
      { path: 's.y', value: '0.1234567890123456789' },
    ]);
  });

  it('in a column read as text, reports long decimals but not whole numbers', () => {
    expect(scan('[{"v":1e400},{"v":10000000000000000003}]')).toMatchObject({ rounded: [], outOfRange: [{ value: '1e400' }] });
    expect(scan('[{"v":1e400},{"v":1234567890123456.78}]').rounded).toEqual([{ path: 'v', value: '1234567890123456.78' }]);
  });
});
