import { describe, expect, it } from 'vitest';
import { detectFile, SNIFF_BYTES, type DetectableTool, type FileSample } from './detect.ts';

const enc = new TextEncoder();

function sample(name: string, content: string | Uint8Array, size?: number, type = ''): FileSample {
  const bytes = typeof content === 'string' ? enc.encode(content) : content;
  return { name, type, size: size ?? bytes.length, head: bytes.slice(0, SNIFF_BYTES) };
}

const ids = (d: ReturnType<typeof detectFile>) => (d.kind === 'match' ? d.matches.map((m) => m.id) : []);

const TOOLS: DetectableTool[] = [
  { id: 'TEXT', detects: [{ extensions: ['.csv', '.json'] }], maxInputBytes: 1000 },
  { id: 'PARQ', detects: [{ magic: ['PAR1'] }] },
  { id: 'MIME', detects: [{ mimeTypes: ['text/csv'] }] },
  { id: 'KEYS', detects: [{ jsonKeys: ['nodes', 'metadata'], label: 'manifest' }] },
  { id: 'ANYJSON', detects: [{ jsonKeys: [] }] },
  { id: 'COLS', detects: [{ extensions: ['.csv'], csvColumns: ['a_col', 'B_COL'], label: 'export' }] },
  { id: 'PATTERN', detects: [{ textPattern: '^tok\\.[a-z]+$', label: 'token' }] },
  { id: 'NONE', detects: [{}] },
];

describe('detectFile (issue #62)', () => {
  it('reports an empty file, whatever its name', () => {
    expect(detectFile(sample('data.csv', ''), TOOLS)).toEqual({ kind: 'empty' });
  });

  it('matches by extension, case-insensitively, for text content', () => {
    expect(ids(detectFile(sample('DATA.CSV', 'x,y\n1,2\n'), TOOLS))).toEqual(['TEXT']);
  });

  it('never offers a text tool a binary file with a text extension', () => {
    const d = detectFile(sample('notes.json', new Uint8Array([0x00, 0xff, 0x10, 0x00])), TOOLS);
    expect(d).toEqual({ kind: 'unknown', label: 'Binary file' });
  });

  it('labels text that is not UTF-8 by its format and encoding, and offers it to no text tool (#43)', () => {
    // "José" in Windows-1252: é is 0xE9, which is not UTF-8.
    const latin1 = new Uint8Array([...enc.encode('name\nJos'), 0xe9, 0x0a]);
    expect(detectFile(sample('orders.csv', latin1), TOOLS)).toEqual({ kind: 'unknown', label: 'CSV, not UTF-8' });
    expect(detectFile(sample('notes.txt', latin1), TOOLS)).toEqual({ kind: 'unknown', label: 'Text, not UTF-8' });
    // UTF-16 by its byte order mark, either way round.
    for (const bom of [[0xff, 0xfe, 0x61, 0x00], [0xfe, 0xff, 0x00, 0x61]]) {
      expect(detectFile(sample('orders.tsv', new Uint8Array(bom)), TOOLS)).toEqual({ kind: 'unknown', label: 'TSV, UTF-16' });
    }
    // UTF-32's marks, including LE's, which starts like UTF-16 LE's.
    for (const bom of [[0xff, 0xfe, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00], [0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x61]]) {
      expect(detectFile(sample('orders.csv', new Uint8Array(bom)), TOOLS)).toEqual({ kind: 'unknown', label: 'CSV, UTF-32' });
    }
    // Not for a binary format's extension, nor for a file with no known extension.
    expect(detectFile(sample('fake.parquet', latin1), TOOLS)).toEqual({ kind: 'unknown', label: 'Binary file' });
    expect(detectFile(sample('orders', latin1), TOOLS)).toEqual({ kind: 'unknown', label: 'Binary file' });
  });

  it('matches magic bytes whatever the name says, and describes the content, not the name', () => {
    const parquet = new Uint8Array([...enc.encode('PAR1'), 0, 1, 2, 3, ...enc.encode('PAR1')]);
    const d = detectFile(sample('renamed.csv', parquet), TOOLS);
    expect(ids(d)).toEqual(['PARQ']);
    expect(d.kind === 'match' && d.label).toBe('Parquet');
  });

  it('matches the browser MIME type, ignoring parameters', () => {
    expect(ids(detectFile(sample('export', 'a,b\n', undefined, 'text/csv; charset=utf-8'), TOOLS))).toEqual(['MIME']);
  });

  it('matches JSON shape: keys of a document, an array’s first object or NDJSON’s first line', () => {
    expect(ids(detectFile(sample('manifest', '{"metadata":{},"nodes":{}}'), TOOLS))).toEqual(['KEYS', 'ANYJSON']);
    expect(ids(detectFile(sample('m.txt', '[{"nodes":1,"metadata":2}]'), TOOLS))).toEqual(['KEYS', 'ANYJSON']);
    expect(ids(detectFile(sample('m.log', '{"nodes":1,"metadata":2}\n{"nodes":3}\n'), TOOLS))).toEqual(['KEYS', 'ANYJSON']);
    expect(ids(detectFile(sample('other', '{"nodes":1}'), TOOLS))).toEqual(['ANYJSON']);
    expect(ids(detectFile(sample('broken', '{"nodes": '), TOOLS))).toEqual([]);
  });

  it('matches JSON keys in a document longer than the sample by the top-level keys it opens with', () => {
    // A minified dbt manifest: one line, far larger than the sample.
    const filler = `"model.p.m":{"name":"m","depends_on":{"nodes":[]},"note":"a \\" quote {[ and a key-like \\"x\\":"}`;
    const big = `{"metadata":{"dbt_schema_version":"v12","nodes":"nested key"},"nodes":{${Array(2000).fill(filler).join(',')}`;
    expect(big.length).toBeGreaterThan(SNIFF_BYTES);
    expect(ids(detectFile(sample('manifest.json', big), TOOLS))).toEqual(['KEYS', 'TEXT']);
    // A key nested below the top level does not count.
    const nested = `{"metadata":{"nodes":{}},"other":{${Array(2000).fill(filler).join(',')}`;
    expect(ids(detectFile(sample('m.json', nested), TOOLS))).toEqual(['TEXT']);
    // Pretty-printed, with a BOM and leading space.
    const pretty = `﻿  {\n  "nodes" : {\n${Array(2000).fill(`    ${filler}`).join(',\n')}`;
    expect(ids(detectFile(sample('p.json', pretty), TOOLS))).toEqual(['TEXT']);
    const prettyBoth = `﻿  {\n  "metadata" : {},\n  "nodes" : {\n${Array(2000).fill(`    ${filler}`).join(',\n')}`;
    expect(ids(detectFile(sample('p.json', prettyBoth), TOOLS))).toEqual(['KEYS', 'TEXT']);
    // Not an object, an object that closes inside the sample, or a sample cut short of the keys.
    expect(ids(detectFile(sample('a.json', `[${big}`), TOOLS))).toEqual(['TEXT']);
    expect(ids(detectFile(sample('c.json', '{"metadata":1} {"nodes":2}', SNIFF_BYTES * 2), TOOLS))).toEqual(['TEXT']);
    expect(ids(detectFile(sample('s.json', '{"metadata":1,"nodes"', SNIFF_BYTES * 2), TOOLS))).toEqual(['TEXT']);
    // Any-JSON (empty keys) still needs a record that parses: unchanged.
    expect(ids(detectFile(sample('x.txt', big), TOOLS))).toEqual(['KEYS']);
  });

  it('puts content matches first and labels the file with the specific match', () => {
    const d = detectFile(sample('x.csv', '﻿"A_Col";b_col;c\n1;2;3\n'), TOOLS);
    expect(ids(d)).toEqual(['COLS', 'TEXT']);
    expect(d.kind === 'match' && d.label).toBe('export');
    expect(d.kind === 'match' && d.matches[0]!.specific).toBe(true);
  });

  it('requires every CSV column', () => {
    expect(ids(detectFile(sample('x.csv', 'a_col,c\n'), TOOLS))).toEqual(['TEXT']);
  });

  it('tests a text pattern against the whole trimmed file only', () => {
    expect(ids(detectFile(sample('t.txt', '  tok.abc\n'), TOOLS))).toEqual(['PATTERN']);
    expect(ids(detectFile(sample('t.txt', 'tok.abc and more'), TOOLS))).toEqual([]);
    // Larger than the sample: the pattern can't see the whole file, so it doesn't match.
    expect(ids(detectFile(sample('t.txt', 'tok.abc', SNIFF_BYTES + 1), TOOLS))).toEqual([]);
  });

  it('marks a match whose tool limit the file exceeds', () => {
    const d = detectFile(sample('big.csv', 'a,b\n', 5000), TOOLS);
    expect(d.kind === 'match' && d.matches).toEqual([{ id: 'TEXT', specific: false, tooLarge: true, maxInputBytes: 1000 }]);
  });

  it("uses the matching rule's own limit over the tool's, so one tool can read each format up to its own size (issue #57)", () => {
    const tools: DetectableTool[] = [
      {
        id: 'STUDIO',
        detects: [
          { magic: ['PAR1'], maxInputBytes: 3000 },
          { extensions: ['.csv'], maxInputBytes: 2000 },
          { extensions: ['.json'] },
        ],
        maxInputBytes: 1000,
      },
    ];
    const at = (name: string, content: string, size: number) => {
      const d = detectFile(sample(name, content, size), tools);
      return d.kind === 'match' ? d.matches[0] : null;
    };
    expect(at('a.parquet', 'PAR1', 2500)).toEqual({ id: 'STUDIO', specific: true, tooLarge: false, maxInputBytes: 3000 });
    // Content wins over the name, as in Data Studio: a Parquet file named .csv gets the Parquet limit.
    expect(at('a.csv', 'PAR1', 2500)).toMatchObject({ tooLarge: false, maxInputBytes: 3000 });
    expect(at('a.csv', 'x,y\n', 2500)).toMatchObject({ tooLarge: true, maxInputBytes: 2000 });
    expect(at('a.csv', 'x,y\n', 1500)).toMatchObject({ tooLarge: false, maxInputBytes: 2000 });
    // A rule without its own limit falls back to the tool's.
    expect(at('a.json', '{"a":1}\n', 1500)).toMatchObject({ tooLarge: true, maxInputBytes: 1000 });
  });

  it('reports unknown text and a known signature it cannot open', () => {
    expect(detectFile(sample('readme.md', '# hello'), TOOLS)).toEqual({ kind: 'unknown', label: 'Text' });
    expect(detectFile(sample('a.pdf', '%PDF-1.7\n'), TOOLS)).toEqual({ kind: 'unknown', label: 'PDF' });
  });

  it('tolerates a UTF-8 character cut at the end of the sample', () => {
    const full = enc.encode('a,b\n' + 'é'.repeat(SNIFF_BYTES));
    const d = detectFile({ name: 'x.csv', type: '', size: full.length, head: full.slice(0, SNIFF_BYTES + 1 - 2) }, TOOLS);
    expect(ids(d)).toEqual(['TEXT']);
  });

  it('labels YAML and TOML files, including non-UTF-8 encodings (#206)', () => {
    const yamlTools: DetectableTool[] = [
      { id: 'CFG', detects: [{ extensions: ['.yaml', '.yml', '.toml'] }] },
    ];
    expect(detectFile(sample('schema.yml', 'version: 2\n'), yamlTools)).toMatchObject({ kind: 'match', label: 'YAML' });
    expect(detectFile(sample('pyproject.toml', '[tool]\nname = "x"\n'), yamlTools)).toMatchObject({ kind: 'match', label: 'TOML' });
    const latin1 = new Uint8Array([...enc.encode('name: Jos'), 0xe9, 0x0a]);
    expect(detectFile(sample('schema.yaml', latin1), yamlTools)).toEqual({ kind: 'unknown', label: 'YAML, not UTF-8' });
    expect(detectFile(sample('pyproject.toml', latin1), yamlTools)).toEqual({ kind: 'unknown', label: 'TOML, not UTF-8' });
  });

  it('matches filename patterns via namePattern and ranks them ahead of generic extension matches (#206)', () => {
    const tools: DetectableTool[] = [
      { id: 'GENERIC_JSON', detects: [{ extensions: ['.json'], jsonKeys: [] }] },
      { id: 'DELTA', detects: [{ extensions: ['.json'], namePattern: '^\\d{20}\\.json$', jsonKeys: [], label: 'Delta transaction log commit' }] },
    ];
    const commit = detectFile(sample('00000000000000000000.json', '{"commitInfo":{"timestamp":1}}\n'), tools);
    expect(commit).toMatchObject({ kind: 'match', label: 'Delta transaction log commit' });
    expect(ids(commit)).toEqual(['DELTA', 'GENERIC_JSON']);
    expect(commit.kind === 'match' && commit.matches[0]!.specific).toBe(true);
    // Also works when the file path includes directories.
    const nested = detectFile(sample('_delta_log/00000000000000000001.json', '{"protocol":{"minReaderVersion":1}}\n'), tools);
    expect(ids(nested)).toEqual(['DELTA', 'GENERIC_JSON']);
    // Regular JSON files do not match the Delta commit namePattern.
    expect(ids(detectFile(sample('orders.json', '{"id":1}\n'), tools))).toEqual(['GENERIC_JSON']);
  });
});
