// Loaded first, so its z.config({ jitless: true }) runs before the schemas below are built:
// Zod otherwise probes `new Function` while building an object schema, which the CSP blocks.
import '@dataopskit/core';
import { z } from 'zod';
import type { ToolDef } from '@dataopskit/core';
import {
  DEFAULT_OPTIONS,
  doctorFile,
  encodeWindows1252,
  MAX_INPUT_BYTES,
  MAX_LISTED,
  SNIFF_CHARS,
  type Dat19Input,
  type Dat19Options,
  type Dat19Output,
} from './logic.ts';

const MiB = 1024 * 1024;
const delimiter = z.enum([',', ';', '\t', '|']);

/**
 * The sample: a Windows-1252 export with semicolons, decimal commas, CRLF line endings, a value
 * that holds a line break, one short record and one long one. Synthetic.
 */
export const SAMPLE_TEXT = [
  'order_id;customer;city;amount_eur;note',
  '1001;Zoë Müller;Köln;12,50;',
  '1002;José Peña;Málaga;7,99;"Leave at the door,\r\nring twice"',
  '1003;François Lefèvre;Besançon;103,00;Café order',
  '1004;Søren Ærø;Århus;5,00',
  '1005;Björk Guðmundsdóttir;Reykjavík;44,10;Gift;wrap it',
  '1006;Siân O’Neill;Cardiff;19,00;Paid in €',
  '',
].join('\r\n');

export const SAMPLE_FILE = (): Dat19Input => ({ name: 'orders-export.csv', bytes: encodeWindows1252(SAMPLE_TEXT) });

export const DAT19_LIMITS = [
  `Files up to ${MAX_INPUT_BYTES / MiB} MiB, read in this tab and never uploaded. The cleaned file is built in this browser.`,
  'Reads UTF-8 (with or without a byte order mark), UTF-16 LE and BE, and Windows-1252 (Latin-1). UTF-16 without a byte order mark is guessed from its zero bytes. Other encodings, such as Shift JIS or Mac Roman, are not detected.',
  `The delimiter (comma, semicolon, tab or pipe), quote and escape are worked out from the first ${SNIFF_CHARS / 1024} KiB. The first line is read as the header.`,
  `Ragged records and mojibake are counted across the whole file; the first ${MAX_LISTED} of each are listed. Nothing is repaired unless you choose it.`,
  'Text files only: Parquet, Excel workbooks and compressed files are refused. SQL loader options for Snowflake, Databricks or DuckDB are not generated yet.',
] as const;

export const dat19Tool: ToolDef<Dat19Input, Dat19Options, Dat19Output> = {
  id: 'DAT-19',
  slug: 'csv-file-load-doctor',
  name: 'CSV File Load Doctor',
  summary:
    'Find out why a CSV file will not load: its encoding, delimiter, quoting and ragged records. Repair what you choose and download it as clean UTF-8.',
  keywords: [
    'csv validator',
    'validate csv',
    'csv encoding checker',
    'fix csv',
    'latin-1',
    'windows-1252',
    'utf-16',
    'mojibake',
    'ragged rows',
    'csv delimiter',
    'bom',
  ],
  category: 'data',
  roles: ['D', 'A', 'P'],
  inputs: ['File'],
  outputs: ['File', 'Table'],
  network: 'assets-only',
  // The file is the user's data.
  shareInput: 'never',
  status: 'beta',
  inputSchema: z.object({ name: z.string(), bytes: z.instanceof(Uint8Array) }),
  optionsSchema: z
    .object({
      encoding: z.enum(['auto', 'utf-8', 'utf-16le', 'utf-16be', 'windows-1252']),
      delimiter: z.enum(['auto', ',', ';', '\t', '|']),
      quote: z.enum(['auto', '"', "'", 'none']),
      escape: z.enum(['auto', 'double', 'backslash']),
      shortRecords: z.enum(['none', 'pad', 'drop']),
      longRecords: z.enum(['none', 'truncate', 'drop']),
      fixMojibake: z.boolean(),
      outputDelimiter: delimiter,
      lineEnding: z.enum(['lf', 'crlf']),
      bom: z.boolean(),
    })
    .strict(),
  limits: { maxInputBytes: MAX_INPUT_BYTES, notes: DAT19_LIMITS },
  sample: { input: SAMPLE_FILE(), options: DEFAULT_OPTIONS, label: 'Synthetic Windows-1252 orders export' },
  related: ['DAT-03', 'DAT-01', 'DAT-07'],
  async run(input, options) {
    return doctorFile(input, options);
  },
};

export default dat19Tool;
