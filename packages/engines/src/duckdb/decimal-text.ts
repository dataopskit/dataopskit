/**
 * Decimals as text, exactly, with their leading zero.
 *
 * DuckDB writes a DECIMAL(p,p) (every value between -1 and 1) without the zero before the point:
 * `CAST(0.25::DECIMAL(2,2) AS VARCHAR)` is `.25`, `-0.05` is `-.05` and `0` is `.00`, while the
 * same values as DECIMAL(3,2) are `0.25`, `-0.05` and `0.00`. A CSV reader then takes `.25` for
 * text, and `.25` never equals the text `0.25` or a DECIMAL(3,2) written as text. The CSV writer
 * and every `CAST(... AS VARCHAR)` share this form, also inside a LIST, STRUCT, MAP or UNION.
 *
 * The fix never goes through DOUBLE. A DECIMAL(p,p) with p < 38 is cast to DECIMAL(p+1,p) first:
 * every value fits, nothing is rounded, and DuckDB then writes the zero. DECIMAL(38,38) has no
 * wider type, so a top-level one is written as text and the zero is added to the text. Inside a
 * LIST, STRUCT, MAP or UNION a DECIMAL(38,38) keeps DuckDB's form (see the README's limits).
 *
 * Pure: builds SQL from DESCRIBE's type names. Tools use textSql for values they compare or show
 * as text, and the engine uses csvSelect for CSV downloads.
 */

/** DuckDB's widest DECIMAL. */
const MAX_PRECISION = 38;

const DECIMAL_AT = /^(?:DECIMAL|NUMERIC)\(\s*(\d+)\s*,\s*(\d+)\s*\)/i;
const WORD_CHAR = /[A-Za-z0-9_]/;

/** DECIMAL(p,s) as a whole type, else null. NUMERIC(p,s) is the same type. */
export function decimalType(type: string): { precision: number; scale: number } | null {
  const trimmed = type.trim();
  const m = DECIMAL_AT.exec(trimmed);
  if (!m || m[0].length !== trimmed.length) return null;
  return { precision: Number(m[1]), scale: Number(m[2]) };
}

/**
 * The type with each DECIMAL(p,p), p < 38, at any depth, written as DECIMAL(p+1,p). Quoted names
 * (STRUCT fields, UNION members) and ENUM labels are left alone, so a field called "DECIMAL(2,2)"
 * stays as it is. Returns `type` itself when nothing needs widening.
 */
export function widenFractionDecimals(type: string): string {
  let out = '';
  let changed = false;
  for (let i = 0; i < type.length; ) {
    const ch = type[i]!;
    if (ch === '"' || ch === "'") {
      // A quoted name or label, with the quote doubled inside.
      let j = i + 1;
      for (; j < type.length; j += 1) {
        if (type[j] === ch) {
          if (type[j + 1] === ch) j += 1;
          else break;
        }
      }
      out += type.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if ((ch === 'D' || ch === 'd' || ch === 'N' || ch === 'n') && (i === 0 || !WORD_CHAR.test(type[i - 1]!))) {
      const m = DECIMAL_AT.exec(type.slice(i));
      if (m) {
        const precision = Number(m[1]);
        const scale = Number(m[2]);
        if (precision === scale && precision < MAX_PRECISION) {
          out += `DECIMAL(${precision + 1},${scale})`;
          changed = true;
        } else out += m[0];
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return changed ? out : type;
}

/** True when DuckDB's own text for `type` can drop a leading zero: a DECIMAL(p,p) at any depth. */
export function hasFractionDecimal(type: string): boolean {
  return widenFractionDecimals(type) !== type || isTopLevelFraction38(type);
}

function isTopLevelFraction38(type: string): boolean {
  const d = decimalType(type);
  return d !== null && d.precision === d.scale && d.precision >= MAX_PRECISION;
}

/** A top-level DECIMAL(38,38) as text, with the zero put back: `.5` → `0.5`, `-.5` → `-0.5`. */
const fraction38Text = (expr: string) => `regexp_replace(CAST(${expr} AS VARCHAR), '^(-?)\\.', '\\10.')`;

/**
 * SQL for the text of `expr`, a value of DuckDB type `type` (as DESCRIBE writes it): DuckDB's own
 * text, except that decimals between -1 and 1 keep the zero before the point (`0.25`, `-0.05`,
 * `0.00`). Exact: no DOUBLE. NULL stays NULL. Text columns come back as they are, so a VARCHAR
 * `.25` stays `.25`.
 */
export function textSql(expr: string, type: string): string {
  if (isTopLevelFraction38(type)) return fraction38Text(expr);
  const wide = widenFractionDecimals(type);
  return wide === type ? `CAST(${expr} AS VARCHAR)` : `CAST(CAST(${expr} AS ${wide}) AS VARCHAR)`;
}

/**
 * The expression a CSV export writes for a column of type `type` named by `ref`, or null when
 * DuckDB's own value already prints right. The widened DECIMAL is still a number, so the CSV
 * writer treats it as before; only its text changes.
 */
export function csvValueSql(ref: string, type: string): string | null {
  if (isTopLevelFraction38(type)) return fraction38Text(ref);
  const wide = widenFractionDecimals(type);
  return wide === type ? null : `CAST(${ref} AS ${wide})`;
}
