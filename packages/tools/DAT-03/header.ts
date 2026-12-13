/**
 * Does a CSV's first row look like data instead of column names (#131)? Pure: it reads the header's
 * cells and a sample of the records under them, and returns the cells that look like values. The
 * answer only adds a warning; it never changes how the file is read.
 *
 * A number or a date in the first row is not enough: wide tables have columns named 2024 and 2025,
 * or 2024-01-01 and 2024-02-01, and pandas writes 0, 1, 2 when a table has no names. So each cell is
 * compared with the values under it, and a real header wins every doubt (spec.md, "First row").
 */

/** Records compared with the header. The first ones are enough to tell names from values. */
export const HEADER_SAMPLE_RECORDS = 100;

const NUMBER = /^[-+]?\d+(?:[.,]\d+)?(?:[eE][-+]?\d{1,3})?$/;
/** 2024-01-31, 31/01/2024, 1/22/20 or 31.01.2024, with an optional time of day and zone. */
const DATE =
  /^(?:\d{4}([-/.])\d{1,2}\1\d{1,2}|\d{1,2}([-/.])\d{1,2}\2(?:\d{4}|\d{2}))(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?: ?[AaPp][Mm])?(?:Z|[-+]\d{2}(?::?\d{2})?)?)?$/;
const BOOLEAN = /^(?:true|false)$/i;
/** Spellings of a missing value: no evidence either way, in the header or under it. */
const MISSING = /^(?:|-|null|none|n\/?a|nan|\\n)$/i;

type Kind = 'number' | 'date' | 'boolean';

function kindOf(cell: string): Kind | null {
  // Dates first: 31.12 is a number, but 31.12.2024 is only a date.
  if (DATE.test(cell)) return 'date';
  if (NUMBER.test(cell)) return 'number';
  if (BOOLEAN.test(cell)) return 'boolean';
  return null;
}

const numberOf = (cell: string): number => Number(cell.replace(',', '.'));
const isYear = (n: number): boolean => Number.isInteger(n) && n >= 1900 && n <= 2100;

/** The same order of magnitude as the values: within ten times the smallest and the largest. */
function near(n: number, values: readonly number[]): boolean {
  const min = Math.min(...values);
  const max = Math.max(...values);
  return n >= Math.min(min * 10, min / 10) && n <= Math.max(max * 10, max / 10);
}

interface NumberCell {
  index: number;
  value: number;
  below: readonly number[];
}

/** True when the header's numbers read as the names of a series of columns rather than as values. */
function areLabels(cells: readonly NumberCell[], header: readonly string[]): boolean {
  const values = cells.map((c) => c.value);
  // Years, unless the values under every one of them are years too.
  if (values.every(isYear)) return !cells.every((c) => c.below.length > 0 && c.below.every(isYear));
  // 0, 1, 2, …: what pandas writes for a table without column names.
  if (values.every((v, i) => v === i)) return true;
  // At least three rising numbers side by side, after the named columns: months, hours, percentiles.
  return (
    cells.length >= 3 &&
    cells[0]!.index > 0 &&
    cells.every((c, i) => i === 0 || (c.index === cells[i - 1]!.index + 1 && c.value > cells[i - 1]!.value)) &&
    header.slice(0, cells[0]!.index).some((cell) => !MISSING.test(cell) && kindOf(cell) === null)
  );
}

/** A row counter that started in the header: 1, then 2, then 3 under it. */
const countsOn = ({ value, below }: NumberCell): boolean =>
  Number.isInteger(value) && below.length > 1 && below.every((v, i) => v === value + i + 1);

/**
 * The header cells that look like values, in column order; empty when the row reads as a header.
 * `sample` holds the first records, as wide as the header; null is an empty field.
 */
export function dataLikeCells(rawHeader: readonly string[], sample: readonly (readonly (string | null)[])[]): string[] {
  const header = rawHeader.map((cell) => cell.trim());
  const found: number[] = [];
  const numbers: NumberCell[] = [];
  for (const [index, cell] of header.entries()) {
    if (MISSING.test(cell)) continue;
    const below = sample.map((row) => (row[index] ?? '').trim()).filter((value) => !MISSING.test(value));
    const kind = kindOf(cell);
    const allOf = (k: Kind) => below.length > 0 && below.every((value) => kindOf(value) === k);
    if (kind === null) {
      // A name over nothing but numbers, dates or booleans: the first row is a header.
      if (allOf('number') || allOf('date') || allOf('boolean')) return [];
    } else if (kind === 'number') {
      // With no records at all, the number itself is the only evidence.
      if (sample.length === 0 || allOf('number')) numbers.push({ index, value: numberOf(cell), below: below.map(numberOf) });
    } else if (allOf(kind)) {
      // A date over dates is a value; a date over numbers names a column of a wide table.
      found.push(index);
    }
  }
  const counter = numbers.filter(countsOn);
  if (found.length > 0 || counter.length > 0 || (numbers.length > 0 && !areLabels(numbers, header))) {
    for (const cell of numbers) {
      if (counter.includes(cell) || cell.below.length === 0 || near(cell.value, cell.below)) found.push(cell.index);
    }
  }
  return found.sort((a, b) => a - b).map((index) => header[index]!);
}
