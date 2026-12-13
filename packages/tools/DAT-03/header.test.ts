import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { scanCsv } from './csv.ts';
import { SAMPLE_FILES } from './tool.ts';

const scan = (text: string) => {
  const result = scanCsv(new TextEncoder().encode(text));
  if (!result.ok) throw new Error(result.message);
  return result;
};
const cells = (...lines: string[]) => scan(`${lines.join('\n')}\n`).headerData;

describe('a first row that looks like data (#131)', () => {
  it.each<[string, string[], string[]]>([
    ['an id, a name and an amount', ['1,Ana,10.5', '2,Bo,7.25', '3,Cy,12'], ['1', '10.5']],
    ['one other record', ['1,Ana,10.5', '2,Bo,20'], ['1', '10.5']],
    ['no other record', ['1,Ana,10.5'], ['1', '10.5']],
    ['an id far below the next ones', ['1,Ana', '2,Bo', '3,Cy'], ['1']],
    ['a counter from 0', ['0,Ana', '1,Bo', '2,Cy'], ['0']],
    ['a long id with leading zeros', ['00412,Ana', '00977,Bo'], ['00412']],
    ['an ISO date', ['2024-01-02,AAPL', '2024-01-03,AAPL'], ['2024-01-02']],
    ['a start and an end date', ['Ana,2024-01-01,2024-02-01', 'Bo,2024-03-01,2024-04-01'], ['2024-01-01', '2024-02-01']],
    ['a day-first date', ['31/01/2024,Ana', '01/02/2024,Bo'], ['31/01/2024']],
    ['a timestamp', ['2024-01-02T09:15:00Z,ok', '2024-01-02T09:16:00Z,ok'], ['2024-01-02T09:15:00Z']],
    ['decimal commas between semicolons', ['1;Ana;10,5', '2;Bo;7,25'], ['1', '10,5']],
    ['a Boolean', ['Ana,true', 'Bo,false'], ['true']],
    ['only numbers', ['1,2,3', '4,5,6'], ['1', '2', '3']],
    ['a year among years', ['2020,Ana', '2021,Bo', '1999,Cy'], ['2020']],
    ['a year beside an id', ['7,Ana,2019', '8,Bo,2021'], ['7', '2019']],
    ['a missing value spelled N/A', ['1,Ana,N/A', '2,Bo,10.5'], ['1']],
    ['spaces after the commas', ['1, Ana, 10.5', '2, Bo, 7.5'], ['1', '10.5']],
    ['quoted values', ['"1","Ana","10.5"', '"2","Bo","7.5"'], ['1', '10.5']],
  ])('warns about %s', (_, lines, expected) => {
    expect(cells(...lines)).toEqual(expected);
  });

  it.each<[string, string[]]>([
    ['ordinary names', ['id,name,amount', '1,Ana,10.5']],
    ['names over text only', ['name,city', 'Ana,Paris']],
    // A wide table: World Bank files have text columns, then one column per year.
    ['years after the named columns', ['Country Name,Country Code,2022,2023,2024', 'France,FRA,67.9,68.1,68.3', 'Chad,TCD,17.7,18.2,18.7']],
    ['years in any order', ['region,2025,2024', 'EMEA,12,10', 'APAC,9,14']],
    ['one year', ['region,2024', 'EMEA,1800', 'APAC,12']],
    ['years and an id column', ['id,2024,2025', '1,2,3']],
    ['only years', ['2023,2024,2025', '10,12,15']],
    ['dates as column names', ['sku,2024-01-01,2024-02-01', 'A,5,7', 'B,6,8']],
    // Johns Hopkins' COVID-19 series: named columns, then one per day, month first.
    ['short dates as column names', ['Province/State,Country/Region,Lat,Long,1/22/20,1/23/20', ',Chad,15.4,18.7,0,0']],
    ['month numbers', ['region,1,2,3,4,5,6,7,8,9,10,11,12', 'EMEA,5,6,7,8,9,10,11,12,13,14,15,16']],
    ['hours from 0', ['sensor,0,1,2,3', 'a,3,1,0,2']],
    ['percentiles', ['service,50,90,99', 'api,40,95,120', 'web,30,70,200']],
    ['quantiles', ['service,0.5,0.9,0.99', 'api,0.1,0.4,0.9']],
    ['numbers of another size than the values', ['service,0.5,0.95', 'api,120,340']],
    // pandas writes 0, 1, 2… when a DataFrame has no column names, with or without its index.
    ['pandas default names', ['0,1,2', '5.1,3.5,1.4', '4.9,3.0,1.4']],
    ['pandas default names and index', [',0,1', '0,5.1,3.5', '1,4.9,3.0']],
    ['a pandas Series', ['city,0', 'Paris,12', 'Lyon,7']],
    ['Booleans as column names', ['region,false,true', 'EMEA,10,12']],
    ['numbers as names of text columns', ['question,1,2', 'q,yes,no']],
    ['versions and codes', ['v1.2,Q1 2024,10-19,2024Q1,$5', 'a,b,c,d,e']],
    ['a header and no records', ['id,name,amount']],
  ])('says nothing about %s', (_, lines) => {
    expect(cells(...lines)).toEqual([]);
  });

  it('never changes what is read', () => {
    const read = scan('1,Ana,10.5\n2,Bo,7.25\n');
    expect(read).toMatchObject({ columns: ['1', 'Ana', '10.5'], records: 1, types: ['BIGINT', 'VARCHAR', 'DECIMAL(3,2)'], renamed: [] });
  });

  it('reads only the first records under the header', () => {
    const rows = Array.from({ length: 150 }, (_, i) => `${i + 2},x`);
    expect(cells('1,Ana', ...rows)).toEqual(['1']);
    // Text past the sample makes the column VARCHAR, but the first records still look like the header.
    expect(cells('1,Ana', ...rows, 'n,x')).toEqual(['1']);
  });

  it('says nothing about the repository samples and fixtures, which all have a header', () => {
    const files = new Map<string, Uint8Array>([['sample', SAMPLE_FILES.csv().bytes!]]);
    for (const dir of ['../DAT-03/fixtures/', '../DAT-19/fixtures/', '../DAT-07/fixtures/', '../DAT-18/fixtures/', '../DAT-01/fixtures/']) {
      const url = new URL(dir, import.meta.url);
      let names: string[] = [];
      try {
        names = readdirSync(url);
      } catch {
        continue;
      }
      for (const name of names) if (/\.(csv|tsv|psv)$/.test(name)) files.set(dir + name, readFileSync(new URL(name, url)));
    }
    let read = 0;
    for (const [name, bytes] of files) {
      const result = scanCsv(bytes);
      if (!result.ok) continue;
      read += 1;
      expect(result.headerData, name).toEqual([]);
    }
    expect(read).toBeGreaterThan(10);
  });
});

describe('a header that holds pipes (#132)', () => {
  it('is reported only for one unquoted column', () => {
    expect(scan('id|name\n1|Ana\n').pipes).toBe(true);
    expect(scan('id|name\n').pipes).toBe(true);
    expect(scan('id\n1\n').pipes).toBe(false);
    expect(scan('id|name,amount\n1,2\n').pipes).toBe(false);
    // Quoted, the pipe belongs to the name.
    expect(scan('"id|name"\n1\n').pipes).toBe(false);
    // Pipes in the records only are values.
    expect(scan('note\na|b\n').pipes).toBe(false);
  });
});
