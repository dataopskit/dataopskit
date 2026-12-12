import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { detectFile, SNIFF_BYTES, type FileSample } from '@dataopskit/core';
import { idn01Tool } from '@dataopskit/tool-idn-01';
import { snf01Tool } from '@dataopskit/tool-snf-01';
import { LIVE_TOOLS } from './registry.ts';
import { doctorTool, dropCatalog, formatSize, IN_PLACE, offersDiagnosis } from './home-drop.ts';
import { dat19Tool } from '@dataopskit/tool-dat-19';
import { STUDIO_PANELS } from './data-studio.ts';
import { FILE_LIMITS } from '@dataopskit/tool-dat-03/logic';

const root = new URL('../../../../', import.meta.url);
const read = (path: string) => new Uint8Array(readFileSync(new URL(path, root)));
const text = (s: string) => new TextEncoder().encode(s);

function sample(name: string, bytes: Uint8Array, size = bytes.length): FileSample {
  return { name, type: '', size, head: bytes.slice(0, SNIFF_BYTES) };
}

const catalog = dropCatalog(LIVE_TOOLS);
const detect = (name: string, bytes: Uint8Array, size?: number) => detectFile(sample(name, bytes, size), catalog);
const ids = (d: ReturnType<typeof detect>) => (d.kind === 'match' ? d.matches.map((m) => m.id) : []);

const STUDIO = ['DAT-03', 'DAT-01', 'SQL-07', 'SQL-04', 'DAT-12', 'DAT-04'];

describe('home drop zone catalog (issue #62)', () => {
  it('lists every live tool that declares detects, and each one opens in place', () => {
    const declared = LIVE_TOOLS.filter((t) => t.detects?.length).map((t) => t.id);
    expect(catalog.map((t) => t.id)).toEqual(declared);
    for (const id of declared) expect(IN_PLACE[id], id).toBeDefined();
    for (const { id } of STUDIO_PANELS) expect(IN_PLACE[id], id).toBe('studio');
  });

  it.each([
    ['orders.csv', 'packages/tools/DAT-03/fixtures/types.csv', 'CSV'],
    ['tab.tsv', 'packages/tools/DAT-03/fixtures/tab.tsv', 'TSV'],
    ['events.json', 'packages/tools/DAT-03/fixtures/events.json', 'JSON'],
    ['events.ndjson', 'packages/tools/DAT-03/fixtures/events.ndjson', 'NDJSON'],
    ['orders.parquet', 'packages/tools/DAT-03/fixtures/orders-snappy.parquet', 'Parquet'],
  ])('offers Data Studio for %s', (name, path, label) => {
    const d = detect(name, read(path));
    expect(ids(d)).toEqual(STUDIO);
    expect(d.kind === 'match' && d.label).toBe(label);
  });

  it('offers SQL Studio alone for a .sql file', () => {
    const d = detect('report.sql', text('select 1;\n'));
    expect(ids(d)).toEqual(['SQL-04']);
    expect(d.kind === 'match' && d.label).toBe('SQL');
  });

  it('offers the JWT Inspector for a JWT in a text file, whatever its name', () => {
    const d = detect('token.txt', text(`${idn01Tool.sample.input.token}\n`));
    expect(ids(d)).toEqual(['IDN-01']);
    expect(d.kind === 'match' && d.label).toBe('JWT');
    expect(ids(detect('token', text(idn01Tool.sample.input.token)))).toEqual(['IDN-01']);
  });

  it('offers SNF-01 first for a metering export, then Data Studio', () => {
    const d = detect('metering.csv', text(snf01Tool.sample.input));
    expect(ids(d)).toEqual(['SNF-01', ...STUDIO]);
    expect(d.kind === 'match' && d.label).toBe('Snowflake WAREHOUSE_METERING_HISTORY export');
    // Quoted, mixed-case headers with an extra column still match.
    expect(ids(detect('quoted.csv', read('packages/tools/SNF-01/fixtures/quoted.csv')))[0]).toBe('SNF-01');
    // A missing required column is an ordinary CSV.
    expect(ids(detect('m.csv', read('packages/tools/SNF-01/fixtures/missing-column.csv')))).toEqual(STUDIO);
  });

  it('offers ORC-11 first for a dbt manifest or run results, even a large minified one, then Data Studio', () => {
    const manifest = read('packages/tools/ORC-11/fixtures/sample/manifest.json');
    const d = detect('manifest.json', manifest);
    expect(ids(d)).toEqual(['ORC-11', ...STUDIO]);
    expect(d.kind === 'match' && d.label).toBe('dbt manifest.json');
    const minified = text(JSON.stringify(JSON.parse(new TextDecoder().decode(manifest))));
    expect(minified.length).toBeGreaterThan(SNIFF_BYTES / 2);
    // 30 MiB on disk: under the 64 MiB manifest limit, not the 32 MiB JSON limit of Data Studio.
    const big = detect('manifest.json', new Uint8Array([...minified, ...text(' '.repeat(SNIFF_BYTES))]), 30 * 1024 * 1024);
    expect(ids(big)[0]).toBe('ORC-11');
    expect(big.kind === 'match' && big.matches[0]!.tooLarge).toBe(false);
    expect(ids(detect('run_results.json', read('packages/tools/ORC-11/fixtures/sample/run_results.json')))[0]).toBe('ORC-11');
  });

    it('says there is no tool for an unknown file', () => {
    expect(detect('photo.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toEqual({ kind: 'unknown', label: 'PNG image' });
    expect(detect('notes.md', text('# Notes\n'))).toEqual({ kind: 'unknown', label: 'Text' });
    expect(detect('data.xlsx', text('PK\x03\x04'))).toEqual({ kind: 'unknown', label: 'ZIP archive (including .xlsx)' });
  });

  it('reports an empty file', () => {
    expect(detect('empty.csv', new Uint8Array())).toEqual({ kind: 'empty' });
  });

  it('follows the content when the extension misleads', () => {
    // Parquet named .csv opens as Parquet (DAT-03 reads the PAR1 header first).
    const parquet = detect('really-parquet.csv', read('packages/tools/DAT-03/fixtures/orders-snappy.parquet'));
    expect(ids(parquet)).toEqual(STUDIO);
    expect(parquet.kind === 'match' && parquet.label).toBe('Parquet');
    // A binary file named .csv, .json or .sql is offered to no one.
    const binary = new Uint8Array([0x00, 0x01, 0xfe, 0xff]);
    for (const name of ['x.csv', 'x.json', 'x.sql']) expect(detect(name, binary)).toEqual({ kind: 'unknown', label: 'Binary file' });
    // A Windows-1252 or UTF-16 CSV says so (#43); still no Data Studio tool reads it.
    expect(detect('windows-1252.csv', read('packages/tools/DAT-19/fixtures/windows-1252.csv'))).toEqual({ kind: 'unknown', label: 'CSV, not UTF-8' });
    expect(detect('utf16le.csv', read('packages/tools/DAT-19/fixtures/utf16le.csv'))).toEqual({ kind: 'unknown', label: 'CSV, UTF-16' });
    // A .parquet name without the PAR1 header is not Parquet.
    expect(detect('fake.parquet', text('a,b\n1,2\n')).kind).toBe('unknown');
    // A JWT named .csv is still a JWT first.
    expect(ids(detect('token.csv', text(idn01Tool.sample.input.token)))).toEqual(['IDN-01', ...STUDIO]);
  });

  it('marks tools whose limit an oversized file exceeds, by format (issue #57)', () => {
    const MiB = 1024 * 1024;
    const d = detect('huge.csv', text('a,b\n1,2\n'), 300 * MiB);
    expect(d.kind).toBe('match');
    if (d.kind !== 'match') return;
    expect(d.matches.every((m) => m.tooLarge)).toBe(true);
    expect(d.matches[0]!.maxInputBytes).toBe(FILE_LIMITS.CSV);
    // The same size of Parquet is within its own, larger limit.
    const parquet = detect('huge.parquet', read('packages/tools/DAT-03/fixtures/orders-zstd.parquet'), 300 * MiB);
    expect(parquet.kind === 'match' && parquet.matches.map((m) => [m.id, m.tooLarge, m.maxInputBytes])).toEqual(
      STUDIO.map((id) => [id, false, FILE_LIMITS.Parquet]),
    );
    const json = detect('huge.ndjson', text('{"a":1}\n'), 300 * MiB);
    expect(json.kind === 'match' && json.matches[0]!.maxInputBytes).toBe(FILE_LIMITS.JSON);
    // A .sql file opens in SQL-04's editor, up to 1 MiB.
    const sql = detect('big.sql', text('select 1'), 2 * MiB);
    expect(sql.kind === 'match' && sql.matches.find((m) => m.id === 'SQL-04')).toMatchObject({ tooLarge: true, maxInputBytes: MiB });
    // SNF-01's limit is 16 MiB; a 20 MiB export is too large for it but not for Data Studio.
    const metering = detect('big-metering.csv', text(snf01Tool.sample.input), 20 * 1024 * 1024);
    expect(metering.kind === 'match' && metering.matches.map((m) => [m.id, m.tooLarge])).toEqual([
      ['SNF-01', true],
      ...STUDIO.map((id) => [id, false]),
    ]);
  });

  it('formats sizes', () => {
    expect(formatSize(1)).toBe('1 byte');
    expect(formatSize(2150)).toBe('2.1 KiB');
    expect(formatSize(30 * 1024 * 1024)).toBe('30.0 MiB');
  });
});

describe('CSV File Load Doctor on the home page (#43)', () => {
  it('is offered by name, opened in place, with its own input limit', () => {
    expect(doctorTool(LIVE_TOOLS)).toEqual({
      id: 'DAT-19',
      name: dat19Tool.name,
      slug: dat19Tool.slug,
      opener: 'doctor',
      detects: [],
      maxInputBytes: dat19Tool.limits.maxInputBytes,
    });
    expect(doctorTool([])).toBeNull();
    // It declares no detects, so it never joins the detection catalog.
    expect(catalog.some((t) => t.id === 'DAT-19')).toBe(false);
  });

  it('is offered for delimited text names only', () => {
    for (const name of ['orders.csv', 'ORDERS.TSV', 'export.txt', ' padded.csv ']) expect(offersDiagnosis(name), name).toBe(true);
    for (const name of ['orders.json', 'orders.parquet', 'orders.csv.gz', 'orders.sql', 'csv']) expect(offersDiagnosis(name), name).toBe(false);
  });

  it('is the answer for a Windows-1252 CSV, which no detected tool opens', () => {
    expect(detect('windows-1252.csv', read('packages/tools/DAT-19/fixtures/windows-1252.csv')).kind).toBe('unknown');
  });
});
