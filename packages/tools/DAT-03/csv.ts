/**
 * CSV import checks for DAT-03 (spec.md, "CSV"). Pure: reads the bytes once, quote-aware,
 * and decides the dialect, the header, every record's width and each column's type before
 * DuckDB reads the file. DuckDB then gets every choice explicitly, so its own sniffing never
 * reinterprets the file (a ragged export can't become one wide field).
 */
import { dataLikeCells, HEADER_SAMPLE_RECORDS } from './header.ts';
import { TypeTally } from './infer.ts';

export type Delimiter = ',' | ';' | '\t';
export const DELIMITERS: readonly Delimiter[] = [',', ';', '\t'];
export const DELIMITER_NAMES: Record<Delimiter, string> = { ',': 'comma', ';': 'semicolon', '\t': 'tab' };

/** A DuckDB scalar type name, as the Preview prints it: BIGINT, DECIMAL(6,2), TIMESTAMPTZ, ... */
export type CsvColumnType = string;

export interface CsvRename {
  index: number;
  from: string;
  to: string;
}

export interface CsvScan {
  ok: true;
  delimiter: Delimiter;
  bom: boolean;
  /** Column names as DuckDB will see them: never empty, unique ignoring case. */
  columns: string[];
  renamed: CsvRename[];
  types: CsvColumnType[];
  /** Per column, every type its values allow (spec.md, "CSV types"), the inferred one first among them. */
  choices: CsvColumnType[][];
  /** Data records, not counting the header. */
  records: number;
  /** Empty lines in a file with more than one column. DuckDB skips them, and so does this count. */
  blankLines: number;
  /** Header cells that look like values, so the file may have no header (#131, header.ts). Usually empty. */
  headerData: string[];
  /** The file has one column and its unquoted name holds pipes, so pipes may separate its columns (#132). */
  pipes: boolean;
}

export interface CsvProblem {
  ok: false;
  code: 'AMBIGUOUS_DIALECT' | 'INVALID_FORMAT' | 'RAGGED_ROW';
  message: string;
  /** RAGGED_ROW: 1-based data record (the header is not counted), and widths. */
  record?: number;
  expected?: number;
  actual?: number;
  /** AMBIGUOUS_DIALECT: how often each candidate appears unquoted in the header. */
  counts?: Partial<Record<Delimiter, number>>;
}

export interface CsvOptions {
  /** An explicit delimiter. Without one, it is detected from the header. */
  delimiter?: Delimiter;
}

export { isCanonicalInt64 } from './infer.ts';

const QUOTE = 34; // "
const LF = 10;
const CR = 13;

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return checkDecoded(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), bytes.length);
  } catch (failure) {
    // Invalid UTF-8 is a TypeError. Anything else (a RangeError when the text is too long for
    // this browser's strings, or memory runs out) is not a property of the file: let it through.
    if (failure instanceof TypeError) return null;
    throw failure;
  }
}

/**
 * Valid UTF-8 never needs more than 3 bytes per UTF-16 code unit. Shorter text means the browser
 * could not hold it all: Chrome's TextDecoder returns "" past V8's longest string (about 512 Mi
 * characters) instead of throwing (measured, issue #57). That is a memory failure, not an empty file.
 */
export function checkDecoded(text: string, byteLength: number): string {
  // + 3: a decoder may drop a leading byte order mark (3 bytes, no character).
  if (text.length * 3 + 3 < byteLength) {
    throw new RangeError(`Invalid string length: ${byteLength.toLocaleString('en-US')} bytes of text is more than this browser can hold at once`);
  }
  return text;
}

/**
 * Counts unquoted delimiter candidates in the first record. A quote opens a quoted value only at
 * the start of a field, as in the record parser, so a stray quote inside a name such as
 * `Title (5" version)` doesn't hide the delimiters after it (issue #145).
 */
export function headerCounts(text: string): Record<Delimiter, number> {
  const counts: Record<Delimiter, number> = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  let fieldStart = true;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') i += 1;
        else inQuotes = false;
      }
      continue;
    }
    if (ch === '\n' || ch === '\r') break;
    if (ch === ',' || ch === ';' || ch === '\t') {
      counts[ch] += 1;
      fieldStart = true;
      continue;
    }
    if (ch === '"' && fieldStart) inQuotes = true;
    fieldStart = false;
  }
  return counts;
}

function fail(code: CsvProblem['code'], message: string, extra: Partial<CsvProblem> = {}): CsvProblem {
  return { ok: false, code, message, ...extra };
}

/** Names DuckDB can hold: an empty name gets column_N, and a repeat (ignoring case) gets _1, _2, ... */
export function uniqueColumnNames(header: readonly string[]): { columns: string[]; renamed: CsvRename[] } {
  const taken = new Set<string>();
  const columns: string[] = [];
  const renamed: CsvRename[] = [];
  header.forEach((raw, index) => {
    let name = raw === '' ? `column_${index + 1}` : raw;
    if (taken.has(name.toLowerCase())) {
      const base = name;
      for (let n = 1; taken.has(name.toLowerCase()); n += 1) name = `${base}_${n}`;
    }
    taken.add(name.toLowerCase());
    columns.push(name);
    if (name !== raw) renamed.push({ index, from: raw, to: name });
  });
  return { columns, renamed };
}

/**
 * Scans a CSV file. Rules (spec.md): strip one UTF-8 BOM; require a header; detect comma,
 * semicolon or tab from the header's unquoted separators (a tie needs an explicit choice);
 * double quotes with doubled inner quotes; embedded line breaks; LF, CRLF (or CR), one style
 * per file; every record as wide as the header; each column typed from every present value by
 * the rules in infer.ts (BOOLEAN, BIGINT, DECIMAL, DOUBLE, DATE, TIMESTAMP, TIMESTAMPTZ), otherwise VARCHAR.
 */
export function scanCsv(bytes: Uint8Array, options: CsvOptions = {}): CsvScan | CsvProblem {
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const text = decodeUtf8(bom ? bytes.subarray(3) : bytes);
  if (text === null) return fail('INVALID_FORMAT', 'The file is not valid UTF-8 text. Save it as UTF-8 and try again.');
  if (text.length === 0) return fail('INVALID_FORMAT', 'The file is empty. A CSV file needs a header row.');
  if (text[0] === '\n' || text[0] === '\r') {
    return fail('INVALID_FORMAT', 'The first line is empty. A CSV file needs a header row on its first line.');
  }

  let delimiter: Delimiter;
  if (options.delimiter) {
    delimiter = options.delimiter;
  } else {
    const counts = headerCounts(text);
    const best = Math.max(...Object.values(counts));
    const winners = DELIMITERS.filter((d) => counts[d] === best);
    if (best > 0 && winners.length > 1) {
      return fail(
        'AMBIGUOUS_DIALECT',
        `The header has as many ${winners.map((d) => DELIMITER_NAMES[d]).join(' as ')} separators (${best} each). Choose the delimiter.`,
        { counts },
      );
    }
    delimiter = best > 0 ? winners[0]! : ',';
  }
  const delim = delimiter.charCodeAt(0);

  let header: string[] | null = null;
  let headerQuoted = false;
  const sample: Array<Array<string | null>> = []; // the first records, to compare with the header
  let width = 0;
  let tallies: TypeTally[] = [];
  let records = 0;
  let blankLines = 0;
  let newline: string | null = null;

  // Current record and field.
  let fields: string[] = [];
  let lexemes: Array<string | null> = []; // null = unquoted empty (SQL NULL)
  let lineHadContent = false;

  const n = text.length;
  let i = 0;
  let recordNumber = 0; // 0 = header, then 1-based data records

  const endRecord = (): CsvProblem | null => {
    if (header === null) {
      header = fields;
      width = header.length;
      tallies = Array.from({ length: width }, () => new TypeTally());
      fields = [];
      lexemes = [];
      recordNumber = 1;
      return null;
    }
    if (!lineHadContent && width > 1) {
      // An empty line: DuckDB skips it when the file has more than one column.
      blankLines += 1;
      fields = [];
      lexemes = [];
      return null;
    }
    if (fields.length !== width) {
      return fail(
        'RAGGED_ROW',
        `Record ${recordNumber} has ${fields.length} ${fields.length === 1 ? 'field' : 'fields'}; the header has ${width}.`,
        { record: recordNumber, expected: width, actual: fields.length },
      );
    }
    for (let c = 0; c < width; c += 1) {
      const lexeme = lexemes[c];
      if (lexeme === null || lexeme === undefined) continue;
      tallies[c]!.add(lexeme);
    }
    if (sample.length < HEADER_SAMPLE_RECORDS) sample.push(lexemes);
    records += 1;
    recordNumber += 1;
    fields = [];
    lexemes = [];
    return null;
  };

  while (i < n) {
    // One field.
    let value: string;
    let quoted = false;
    if (text.charCodeAt(i) === QUOTE) {
      quoted = true;
      lineHadContent = true;
      const start = i;
      i += 1;
      let out = '';
      let chunk = i;
      for (;;) {
        if (i >= n) {
          return fail(
            'INVALID_FORMAT',
            `A quoted value that starts in ${recordNumber === 0 ? 'the header' : `record ${recordNumber}`} is never closed.`,
            { record: recordNumber || undefined },
          );
        }
        if (text.charCodeAt(i) === QUOTE) {
          if (text.charCodeAt(i + 1) === QUOTE) {
            out += text.slice(chunk, i + 1);
            i += 2;
            chunk = i;
            continue;
          }
          out += text.slice(chunk, i);
          i += 1;
          break;
        }
        i += 1;
      }
      value = out;
      if (i < n) {
        const next = text.charCodeAt(i);
        if (next !== delim && next !== LF && next !== CR) {
          return fail(
            'INVALID_FORMAT',
            `${recordNumber === 0 ? 'The header' : `Record ${recordNumber}`} has text after a closing quote, at character ${i - start}.`,
            { record: recordNumber || undefined },
          );
        }
      }
    } else {
      const start = i;
      while (i < n) {
        const c = text.charCodeAt(i);
        if (c === delim || c === LF || c === CR) break;
        i += 1;
      }
      value = text.slice(start, i);
      if (value !== '') lineHadContent = true;
    }
    fields.push(value);
    lexemes.push(!quoted && value === '' ? null : value);
    if (header === null && quoted) headerQuoted = true;

    if (i >= n) {
      // End of file without a final line break.
      if (fields.length > 1 || lineHadContent) {
        const problem = endRecord();
        if (problem) return problem;
      }
      break;
    }
    const c = text.charCodeAt(i);
    if (c === delim) {
      i += 1;
      lineHadContent = true;
      if (i >= n) {
        // A trailing delimiter at the end of the file: one more empty field.
        fields.push('');
        lexemes.push(null);
        const problem = endRecord();
        if (problem) return problem;
      }
      continue;
    }
    // A line break.
    const terminator = c === CR && text.charCodeAt(i + 1) === LF ? '\r\n' : c === CR ? '\r' : '\n';
    if (newline === null) newline = terminator;
    else if (newline !== terminator) {
      return fail(
        'INVALID_FORMAT',
        `The file mixes line endings (${describeNewline(newline)} and ${describeNewline(terminator)}), near record ${recordNumber}. Save it with one line ending style.`,
        { record: recordNumber || undefined },
      );
    }
    i += terminator.length;
    const problem = endRecord();
    if (problem) return problem;
    lineHadContent = false;
  }

  if (header === null) return fail('INVALID_FORMAT', 'The file has no header row.');
  const headerRow = header as string[];
  const nulColumn = headerRow.findIndex((name) => name.includes('\0'));
  if (nulColumn >= 0) {
    return fail(
      'INVALID_FORMAT',
      `Header column ${nulColumn + 1} contains a NUL (\\0) byte, which SQL column names cannot hold. Remove the NUL byte and open the file again.`,
    );
  }
  const names = uniqueColumnNames(headerRow);
  return {
    ok: true,
    delimiter,
    bom,
    columns: names.columns,
    renamed: names.renamed,
    // All-absent columns stay VARCHAR.
    types: tallies.map((t) => t.inferred()),
    choices: tallies.map((t) => t.choices()),
    records,
    blankLines,
    headerData: dataLikeCells(header, sample),
    pipes: width === 1 && !headerQuoted && (header as string[])[0]!.includes('|'),
  };
}

function describeNewline(nl: string): string {
  return nl === '\r\n' ? 'CRLF' : nl === '\r' ? 'CR' : 'LF';
}
