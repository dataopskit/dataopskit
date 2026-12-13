import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import {
  cleanedName,
  DEFAULT_OPTIONS,
  doctorFile,
  encodeWindows1252,
  firstInvalidUtf8,
  lineList,
  MAX_INPUT_BYTES,
  MAX_LISTED,
  records,
  repairMojibake,
  sniffDialect,
  writeField,
  type Dat19Options,
  type Dat19Output,
} from './logic.ts';
import { dat19Tool, SAMPLE_FILE } from './tool.ts';
import { FILE_LOAD_DOCTOR_PATH } from '../DAT-03/logic.ts';

const fixture = (name: string) => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)));

function run(name: string, options: Partial<Dat19Options> = {}, bytes: Uint8Array = fixture(name)) {
  return doctorFile({ name, bytes }, { ...DEFAULT_OPTIONS, ...options });
}

function ok(name: string, options: Partial<Dat19Options> = {}, bytes?: Uint8Array): { output: Dat19Output; codes: string[] } {
  const result = run(name, options, bytes);
  if (!result.ok) throw new Error(`${name}: ${JSON.stringify(result.diagnostics)}`);
  return { output: result.output, codes: result.diagnostics.map((d) => d.code) };
}

function errorCode(name: string, options: Partial<Dat19Options> = {}, bytes?: Uint8Array): string {
  const result = run(name, options, bytes);
  if (result.ok) throw new Error(`${name} was read`);
  return result.diagnostics.find((d) => d.level === 'error')!.code;
}

const cleanedText = (output: Dat19Output) => new TextDecoder().decode(output.cleaned!.bytes);
const NAMES = ['Zoë Müller', 'José Peña', 'Lefèvre, François'];
const UTF8_CLEAN = 'id,name,city,amount\n1,Zoë Müller,Köln,12.50\n2,José Peña,Málaga,7.99\n3,"Lefèvre, François",Besançon,103.00\n';

describe('encoding (#12)', () => {
  it.each([
    ['utf8.csv', 'utf-8', false, 'detected'],
    ['utf8-bom.csv', 'utf-8', true, 'bom'],
    ['utf16le.csv', 'utf-16le', true, 'bom'],
    ['utf16be.csv', 'utf-16be', true, 'bom'],
    ['utf16le-nobom.csv', 'utf-16le', false, 'detected'],
    ['windows-1252.csv', 'windows-1252', false, 'detected'],
  ] as const)('reads %s as %s', (file, name, bom, source) => {
    const { output } = ok(file);
    expect(output.encoding).toMatchObject({ name, bom, source });
    expect(output.preview.slice(1).map((r) => r[1])).toEqual(NAMES);
    // Every encoding cleans to the same UTF-8 bytes.
    expect(cleanedText(output)).toBe(UTF8_CLEAN);
  });

  it('labels Windows-1252 as Latin-1 and says which byte is not UTF-8', () => {
    const { output } = ok('windows-1252.csv');
    expect(output.encoding.label).toBe('Windows-1252 (Latin-1)');
    // "Zoë" after a CRLF header: ë is 0xEB, the 26th byte of the file.
    expect(output.encoding.reason).toContain('Byte 26 (0xEB) is not valid UTF-8');
    expect(output.repairs).toContain('Re-encoded from Windows-1252 (Latin-1) to UTF-8.');
  });

  it('says ASCII is read as UTF-8, and repairs nothing in a clean file', () => {
    const { output, codes } = ok('ascii.csv');
    expect(output.encoding.reason).toMatch(/ASCII/);
    expect(output.repairs).toEqual([]);
    expect(codes).toEqual([]);
    expect(cleanedText(output)).toBe('id,name\n1,alpha\n2,beta\n');
  });

  it('notes UTF-16 read without a byte order mark', () => {
    expect(ok('utf16le-nobom.csv').codes).toContain('NO_BOM');
  });

  it('keeps or drops the byte order mark as asked, and says so', () => {
    const kept = ok('utf8-bom.csv', { bom: true }).output;
    expect([...kept.cleaned!.bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(kept.repairs).toEqual([]);
    expect(ok('utf8-bom.csv').output.repairs).toEqual(['Removed the UTF-8 byte order mark.']);
    expect(ok('utf8.csv', { bom: true }).output.repairs).toEqual(['Added a UTF-8 byte order mark.']);
  });

  it('decodes a chosen encoding even when it is wrong, and warns', () => {
    const forced = run('windows-1252.csv', { encoding: 'utf-8' });
    expect(forced.ok).toBe(true);
    expect(forced.diagnostics.map((d) => d.code)).toContain('INVALID_BYTES');
    expect(ok('utf8.csv', { encoding: 'windows-1252' }).output.encoding.source).toBe('chosen');
  });

  it('warns about Windows-1252 bytes that have no character', () => {
    const bytes = Uint8Array.from([...new TextEncoder().encode('id,v\n1,'), 0x81, 0x0a]);
    expect(ok('c1.csv', {}, bytes).codes).toContain('CONTROL_CHARACTERS');
  });

  it.each([
    ['workbook.xlsx', undefined, 'NOT_TEXT'],
    ['parquet', Uint8Array.from([0x50, 0x41, 0x52, 0x31, 1, 2, 3]), 'NOT_TEXT'],
    ['gzip', Uint8Array.from([0x1f, 0x8b, 8, 0]), 'NOT_TEXT'],
    ['nul', Uint8Array.from([0x61, 0x00, 0x00, 0x00, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67]), 'NOT_TEXT'],
    ['utf32', Uint8Array.from([0xff, 0xfe, 0, 0, 0x61, 0, 0, 0]), 'UNSUPPORTED_ENCODING'],
    ['empty', new Uint8Array(0), 'EMPTY_FILE'],
    ['spaces', new TextEncoder().encode('  \n \n'), 'EMPTY_FILE'],
  ])('refuses %s', (name, bytes, code) => {
    expect(errorCode(name, {}, bytes)).toBe(code);
  });

  it('names an Excel workbook and how to fix it', () => {
    const result = run('workbook.xlsx');
    expect(!result.ok && result.diagnostics[0]!.message).toMatch(/xlsx workbook.*Export the sheet as CSV/);
  });

  it('refuses a file over the limit without reading it', () => {
    const big = { name: 'big.csv', bytes: { length: MAX_INPUT_BYTES + 1 } as Uint8Array };
    const result = doctorFile(big, DEFAULT_OPTIONS);
    expect(!result.ok && result.diagnostics[0]!.code).toBe('FILE_TOO_LARGE');
  });
});

describe('firstInvalidUtf8', () => {
  const at = (...b: number[]) => firstInvalidUtf8(Uint8Array.from(b));
  it('agrees with a fatal TextDecoder on boundary sequences', () => {
    const cases = [
      [0x41],
      [0xc2, 0x80],
      [0xc1, 0xbf], // overlong
      [0xe0, 0x9f, 0x80], // overlong
      [0xe0, 0xa0, 0x80],
      [0xed, 0x9f, 0xbf],
      [0xed, 0xa0, 0x80], // surrogate
      [0xef, 0xbf, 0xbf],
      [0xf0, 0x8f, 0xbf, 0xbf], // overlong
      [0xf0, 0x90, 0x80, 0x80],
      [0xf4, 0x8f, 0xbf, 0xbf],
      [0xf4, 0x90, 0x80, 0x80], // past U+10FFFF
      [0xf5, 0x80, 0x80, 0x80],
      [0xe2, 0x82], // truncated
      [0x80],
    ];
    for (const c of cases) {
      let valid = true;
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(c));
      } catch {
        valid = false;
      }
      expect(at(...c) === -1, c.map((x) => x.toString(16)).join(' ')).toBe(valid);
    }
  });
  it('returns the offset of the first bad byte', () => {
    expect(at(0x61, 0x62, 0xe9, 0x63)).toBe(2);
  });
});

describe('dialect', () => {
  it.each([
    ['utf8.csv', ',', '"', 'double', 4],
    ['semicolon.csv', ';', '"', 'double', 3],
    ['tab.tsv', '\t', '"', 'double', 3],
    ['pipe.psv', '|', '"', 'double', 3],
    ['backslash.csv', ',', '"', 'backslash', 2],
    ['single-quote.csv', ',', "'", 'double', 3],
  ] as const)('detects %s', (file, delimiter, quote, escape, columns) => {
    const { output, codes } = ok(file);
    expect(output.dialect).toMatchObject({ delimiter, quote, escape, source: 'detected' });
    expect(output.header).toHaveLength(columns);
    expect(codes).not.toContain('RAGGED_RECORDS');
    expect(codes).not.toContain('TEXT_AFTER_QUOTE');
  });

  it('reads backslash escapes and writes them as doubled quotes', () => {
    const { output } = ok('backslash.csv');
    expect(output.preview.slice(1).map((r) => r[1])).toEqual(['She said "hi"', 'Path C:\\tmp', 'plain']);
    expect(cleanedText(output)).toBe('id,quote\n1,"She said ""hi"""\n2,Path C:\\tmp\n3,plain\n');
    expect(output.repairs).toContain('Rewrote quoting as double quotes, with a quote inside a value doubled ("").');
  });

  it('keeps decimal commas in one value when the delimiter becomes a comma', () => {
    const { output } = ok('semicolon.csv');
    expect(cleanedText(output)).toBe('id,price,label\n1,"1,50",a;b\n2,"2,75",c\n3,"10,00",d\n');
    expect(output.repairs).toContain('Changed the delimiter from semicolon to comma.');
  });

  it('can keep the delimiter', () => {
    expect(cleanedText(ok('semicolon.csv', { outputDelimiter: ';' }).output)).toBe('id;price;label\n1;1,50;"a;b"\n2;2,75;c\n3;10,00;d\n');
  });

  it('flags a tie between delimiters and uses the chosen one', () => {
    const bytes = new TextEncoder().encode('a,b;c\n1,2;3\n');
    const { output, codes } = ok('tie.csv', {}, bytes);
    expect(codes).toContain('AMBIGUOUS_DIALECT');
    expect(output.dialect.delimiter).toBe(',');
    expect(ok('tie.csv', { delimiter: ';' }, bytes).output.header).toEqual(['a,b', 'c']);
  });

  it('reads a one-column file', () => {
    const { output } = ok('one.csv', {}, new TextEncoder().encode('name\nAnn\nBo\n'));
    expect(output.header).toEqual(['name']);
    expect(output.records).toBe(2);
  });

  it('reports a chosen dialect as chosen', () => {
    expect(ok('utf8.csv', { delimiter: ',', quote: '"', escape: 'double' }).output.dialect.source).toBe('chosen');
  });

  it('sniffs only the start of a large file, ignoring a record cut at the sample edge', () => {
    const row = '1,"a value with, a comma",3\n';
    const text = `x,y,z\n${row.repeat(5000)}`;
    expect(sniffDialect(text).dialect).toEqual({ delimiter: ',', quote: '"', escape: 'double' });
  });
});

describe('records', () => {
  it('counts line endings, embedded breaks and lines', () => {
    const { output } = ok('embedded-newline.csv');
    expect(output.dialect.embeddedBreaks).toBe(1);
    expect(output.records).toBe(2);
    expect(cleanedText(output)).toBe('id,note\n1,"line one\nline two"\n2,single\n');
  });

  it('starts each record on the right line after an embedded break', () => {
    const list = [...records('a,b\n1,"x\ny"\n2,z\n', { delimiter: ',', quote: '"', escape: 'double' })];
    expect(list.map((r) => r.line)).toEqual([1, 2, 4]);
  });

  it('reports mixed line endings and writes one style', () => {
    const { output, codes } = ok('mixed-endings.csv');
    expect(codes).toContain('MIXED_LINE_ENDINGS');
    expect(output.dialect.lineEndings).toEqual({ lf: 2, crlf: 2, cr: 0 });
    expect(cleanedText(output)).toBe('id,name\n1,a\n2,b\n3,c\n');
    expect(cleanedText(ok('mixed-endings.csv', { lineEnding: 'crlf' }).output)).toBe('id,name\r\n1,a\r\n2,b\r\n3,c\r\n');
    expect(output.repairs).toContain('Changed 2 line endings (CRLF) to LF.');
  });

  it('leaves blank lines out', () => {
    const { output } = ok('blank-lines.csv');
    expect(output.dialect.blankLines).toBe(2);
    expect(output.records).toBe(2);
    expect(cleanedText(output)).toBe('id,name\n1,a\n2,b\n');
    expect(output.repairs).toContain('Left out 2 blank lines.');
  });

  it('keeps a quoted empty value apart from a missing one', () => {
    expect(cleanedText(ok('quoted-empty.csv').output)).toBe('id,a,b\n1,"",\n');
  });

  it('reads a header with no records', () => {
    const { output } = ok('header-only.csv');
    expect(output.records).toBe(0);
    expect(cleanedText(output)).toBe('id,name,city\n');
  });

  it('reads a last record without a line break, and a trailing delimiter', () => {
    expect(cleanedText(ok('x.csv', {}, new TextEncoder().encode('a,b\n1,')).output)).toBe('a,b\n1,\n');
  });

  it('reads a stray quote as text when quoting would swallow the file, and says so', () => {
    const { output, codes } = ok('unclosed-quote.csv');
    expect(output.dialect.quote).toBe('none');
    expect(codes).toContain('QUOTES_AS_TEXT');
    expect(output.preview[1]).toEqual(['1', '"never closed']);
    expect(cleanedText(output)).toBe('id,note\n1,"""never closed"\n2,ok\n');
  });

  it('refuses an unclosed quote when quoting is chosen, and names its line', () => {
    const result = run('unclosed-quote.csv', { quote: '"' });
    expect(result.ok).toBe(false);
    const error = result.diagnostics.find((d) => d.code === 'UNCLOSED_QUOTE')!;
    expect(error.message).toContain('starts on line 2');
    expect(error.message).toContain('set Quote to "None"');
  });

  it('keeps text after a closing quote and says where', () => {
    const { output, codes } = ok('x.csv', { quote: '"' }, new TextEncoder().encode('a,b\n1,"x"y\n2,z\n'));
    expect(codes).toContain('TEXT_AFTER_QUOTE');
    expect(output.preview[1]).toEqual(['1', 'xy']);
  });

  it('flags empty and repeated header names', () => {
    const { codes } = ok('x.csv', {}, new TextEncoder().encode('id,,Name,name\n1,2,3,4\n'));
    expect(codes).toContain('HEADER_NAMES');
  });
});

describe('ragged records: nothing is repaired until chosen', () => {
  it('lists them and builds no file', () => {
    const { output, codes } = ok('ragged.csv');
    expect(codes).toContain('RAGGED_RECORDS');
    expect(output.ragged.short).toBe(2);
    expect(output.ragged.long).toBe(1);
    expect(output.ragged.listed).toEqual([
      { record: 2, line: 3, fields: 3, snippet: '2,Bo,Rome', action: 'listed' },
      { record: 3, line: 4, fields: 5, snippet: '3,Cy,Lima,30,extra', action: 'listed' },
      { record: 4, line: 5, fields: 2, snippet: '4,Di', action: 'listed' },
    ]);
    expect(output.cleaned).toBeNull();
    expect(output.blocked).toBe('Choose what to do with short and long records to build the cleaned file.');
  });

  it('still needs a choice for the other kind', () => {
    expect(ok('ragged.csv', { shortRecords: 'pad' }).output.blocked).toBe('Choose what to do with long records to build the cleaned file.');
    expect(ok('ragged.csv', { longRecords: 'drop' }).output.blocked).toBe('Choose what to do with short records to build the cleaned file.');
  });

  it('pads and truncates, and records what it did', () => {
    const { output } = ok('ragged.csv', { shortRecords: 'pad', longRecords: 'truncate' });
    expect(cleanedText(output)).toBe('id,name,city,amount\n1,Ann,Oslo,10\n2,Bo,Rome,\n3,Cy,Lima,30\n4,Di,,\n5,Ed,Pune,50\n');
    expect(output.repairs).toEqual(['Padded 2 short records with empty fields (lines 3 and 5).', 'Cut 1 long record to 4 fields (line 4), losing 1 non-empty value.']);
    expect(output.ragged.listed.map((r) => r.action)).toEqual(['padded', 'truncated', 'padded']);
    expect(output.cleaned!.records).toBe(5);
  });

  it('drops', () => {
    const { output } = ok('ragged.csv', { shortRecords: 'drop', longRecords: 'drop' });
    expect(cleanedText(output)).toBe('id,name,city,amount\n1,Ann,Oslo,10\n5,Ed,Pune,50\n');
    expect(output.repairs).toEqual(['Dropped 2 short records (lines 3 and 5).', 'Dropped 1 long record (line 4).']);
    expect(output.cleaned!.records).toBe(2);
  });

  it(`lists the first ${MAX_LISTED} and counts the rest`, () => {
    const text = `a,b\n${'1\n'.repeat(MAX_LISTED + 50)}`;
    const { output } = ok('x.csv', { shortRecords: 'pad' }, new TextEncoder().encode(text));
    expect(output.ragged.short).toBe(MAX_LISTED + 50);
    expect(output.ragged.listed).toHaveLength(MAX_LISTED);
    expect(output.repairs[0]).toBe(`Padded ${MAX_LISTED + 50} short records with empty fields (lines 2, 3, 4, 5, 6 and ${MAX_LISTED + 45} more).`);
  });

  it('cuts a long snippet', () => {
    const text = `a,b\n1,2,${'x'.repeat(500)}\n`;
    const snippet = ok('x.csv', {}, new TextEncoder().encode(text)).output.ragged.listed[0]!.snippet;
    expect(snippet).toHaveLength(121);
    expect(snippet.endsWith('…')).toBe(true);
  });
});

describe('mojibake', () => {
  it('finds it, and repairs it only when asked', () => {
    const found = ok('mojibake.csv');
    expect(found.codes).toContain('MOJIBAKE');
    expect(found.output.mojibake.values).toBe(4);
    expect(found.output.mojibake.listed.map((m) => [m.record, m.column, m.after])).toEqual([
      [1, 'name', 'Café'],
      [1, 'note', 'naïve “quote”'],
      [3, 'name', 'Zoë'],
      [3, 'note', '€5 fee'],
    ]);
    // Detection alone leaves the values as they were.
    expect(cleanedText(found.output)).toContain('CafÃ©');
    const fixed = ok('mojibake.csv', { fixMojibake: true }).output;
    expect(cleanedText(fixed)).toBe('id,name,note\n1,Café,naïve “quote”\n2,Plain,ok\n3,Zoë,€5 fee\n');
    expect(fixed.repairs).toContain('Repaired mojibake in 4 values.');
  });

  it('counts only values the cleaned file keeps', () => {
    const text = 'id,name\n1,CafÃ©\n2,ZoÃ«,extra\n3\n';
    const bytes = new TextEncoder().encode(text);
    // Undecided ragged records are still checked.
    expect(ok('x.csv', {}, bytes).output.mojibake.values).toBe(2);
    const dropped = ok('x.csv', { fixMojibake: true, shortRecords: 'drop', longRecords: 'drop' }, bytes).output;
    expect(dropped.mojibake.values).toBe(1);
    expect(dropped.mojibake.listed.map((m) => m.after)).toEqual(['Café']);
    expect(dropped.repairs).toContain('Repaired mojibake in 1 value.');
    expect(cleanedText(dropped)).toBe('id,name\n1,Café\n');
  });

  it('only reverses sequences that form valid UTF-8', () => {
    expect(repairMojibake('CafÃ©')).toBe('Café');
    expect(repairMojibake('â‚¬5')).toBe('€5');
    // The 0x9D byte of ” decodes to U+009D in browsers.
    expect(repairMojibake('â€\u009d')).toBe('”');
    for (const fine of ['Ãx', 'Ã', 'Â', 'Ã© is fine', 'São Paulo', 'Ångström', 'naïve', 'Ã€']) {
      expect(repairMojibake(fine)).toBe(fine.replace('Ã©', 'é').replace('Ã€', 'À'));
    }
  });
});

describe('the sample', () => {
  it('is Windows-1252 with semicolons, a value that breaks a line, and ragged records', async () => {
    const result = await executeTool(dat19Tool, SAMPLE_FILE(), dat19Tool.sample.options);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const out = result.output;
    expect(out.encoding.name).toBe('windows-1252');
    expect(out.dialect).toMatchObject({ delimiter: ';', quote: '"', escape: 'double', embeddedBreaks: 1 });
    expect(out.dialect.lineEndings.crlf).toBe(7);
    expect(out.records).toBe(6);
    expect(out.ragged.listed.map((r) => [r.record, r.fields])).toEqual([
      [4, 4],
      [5, 6],
    ]);
    expect(out.cleaned).toBeNull();
    const repaired = await executeTool(dat19Tool, SAMPLE_FILE(), { ...dat19Tool.sample.options, shortRecords: 'pad', longRecords: 'truncate' });
    expect(repaired.ok && new TextDecoder().decode(repaired.output.cleaned!.bytes)).toBe(
      [
        'order_id,customer,city,amount_eur,note',
        '1001,Zoë Müller,Köln,"12,50",',
        '1002,José Peña,Málaga,"7,99","Leave at the door,\r\nring twice"',
        '1003,François Lefèvre,Besançon,"103,00",Café order',
        '1004,Søren Ærø,Århus,"5,00",',
        '1005,Björk Guðmundsdóttir,Reykjavík,"44,10",Gift',
        '1006,Siân O’Neill,Cardiff,"19,00",Paid in €',
        '',
      ].join('\n'),
    );
  });

  it('rejects unknown options', async () => {
    const result = await executeTool(dat19Tool, SAMPLE_FILE(), { ...DEFAULT_OPTIONS, extra: 1 } as unknown as Dat19Options);
    expect(result.ok).toBe(false);
  });
});

describe('helpers', () => {
  it("is the page DAT-03's CSV errors link to", () => {
    expect(FILE_LOAD_DOCTOR_PATH).toBe(`/tools/${dat19Tool.slug}/`);
    // Data Studio sends pipe-separated files here, saying they can be saved with commas (#132).
    expect(cleanedText(ok('id-name.csv', {}, new TextEncoder().encode('id|name\n1|Ana\n')).output)).toBe('id,name\n1,Ana\n');
  });
  it('names the cleaned file safely', () => {
    expect(cleanedName('Orders Export (1).CSV', ',')).toBe('Orders_Export_1_.clean.csv');
    expect(cleanedName('data.txt', '\t')).toBe('data.clean.tsv');
    expect(cleanedName('.csv', ',')).toBe('file.clean.csv');
  });
  it('quotes only when RFC 4180 needs it', () => {
    expect(writeField('a', false, ',')).toBe('a');
    expect(writeField('a,b', false, ',')).toBe('"a,b"');
    expect(writeField('a;b', false, ',')).toBe('a;b');
    expect(writeField('say "hi"', false, ',')).toBe('"say ""hi"""');
    expect(writeField('', true, ',')).toBe('""');
    expect(writeField('', false, ',')).toBe('');
  });
  it('lists lines', () => {
    expect(lineList([4])).toBe('line 4');
    expect(lineList([3, 9])).toBe('lines 3 and 9');
    expect(lineList([1, 2, 3, 4, 5, 6, 7])).toBe('lines 1, 2, 3, 4, 5 and 2 more');
    expect(lineList([1, 2], 1500)).toBe('lines 1, 2 and 1,498 more');
  });
  it('encodes Windows-1252 and refuses what it cannot hold', () => {
    expect([...encodeWindows1252('é€’')]).toEqual([0xe9, 0x80, 0x92]);
    expect(() => encodeWindows1252('日本')).toThrow(RangeError);
  });
});
