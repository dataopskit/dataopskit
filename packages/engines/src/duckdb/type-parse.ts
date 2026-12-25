/**
 * Recursive-descent parser for DuckDB SQL type strings as returned by `DESCRIBE`
 * (e.g. `STRUCT("HUGEINT" INTEGER, a UHUGEINT[])`, `MAP(VARCHAR, TIME WITH TIME ZONE)`,
 * `ENUM('HUGEINT', 'b')`, `INTEGER[3][]`).
 *
 * Pure TypeScript, zero dependencies. Used by export.ts (to distinguish field names and
 * enum labels from actual HUGEINT/UHUGEINT types) and arrow.ts (to recover DuckDB types
 * inside MAP columns where DuckDB's Arrow exporter omits extension metadata).
 */

export type DuckDBType =
  | { kind: 'scalar'; name: string }
  | { kind: 'enum'; values: string[] }
  | { kind: 'list'; element: DuckDBType }
  | { kind: 'array'; element: DuckDBType; size: number }
  | { kind: 'struct'; fields: Array<{ name: string; type: DuckDBType }> }
  | { kind: 'map'; key: DuckDBType; value: DuckDBType }
  | { kind: 'union'; fields: Array<{ name: string; type: DuckDBType }> };

class TypeParser {
  private pos = 0;

  constructor(private readonly input: string) {}

  parse(): DuckDBType | null {
    const type = this.parseType();
    if (!type) return null;
    this.skipWs();
    return this.pos === this.input.length ? type : null;
  }

  private skipWs(): void {
    while (this.pos < this.input.length && /\s/.test(this.input[this.pos]!)) {
      this.pos += 1;
    }
  }

  private peek(): string | undefined {
    this.skipWs();
    return this.input[this.pos];
  }

  private consume(ch: string): boolean {
    this.skipWs();
    if (this.input[this.pos] === ch) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private readQuoted(quote: '"' | "'"): string | null {
    this.skipWs();
    if (this.input[this.pos] !== quote) return null;
    this.pos += 1;
    let out = '';
    while (this.pos < this.input.length) {
      const ch = this.input[this.pos]!;
      this.pos += 1;
      if (ch === quote) {
        if (this.input[this.pos] === quote) {
          out += quote;
          this.pos += 1;
          continue;
        }
        return out;
      }
      out += ch;
    }
    return null;
  }

  private readWord(): string | null {
    this.skipWs();
    const start = this.pos;
    while (this.pos < this.input.length && !/[\s(),[\]"']/.test(this.input[this.pos]!)) {
      this.pos += 1;
    }
    return this.pos > start ? this.input.slice(start, this.pos) : null;
  }

  private readFieldName(): string | null {
    this.skipWs();
    if (this.input[this.pos] === '"') return this.readQuoted('"');
    return this.readWord();
  }

  private skipBalancedParens(): boolean {
    if (!this.consume('(')) return false;
    let depth = 1;
    while (this.pos < this.input.length && depth > 0) {
      const ch = this.input[this.pos]!;
      if (ch === "'" || ch === '"') {
        if (this.readQuoted(ch) === null) return false;
        continue;
      }
      this.pos += 1;
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
    }
    return depth === 0;
  }

  private parseFields(): Array<{ name: string; type: DuckDBType }> | null {
    if (!this.consume('(')) return null;
    const fields: Array<{ name: string; type: DuckDBType }> = [];
    if (this.consume(')')) return fields;
    for (;;) {
      const name = this.readFieldName();
      if (name === null) return null;
      const type = this.parseType();
      if (!type) return null;
      fields.push({ name, type });
      if (this.consume(',')) continue;
      if (this.consume(')')) return fields;
      return null;
    }
  }

  private parseEnumValues(): string[] | null {
    if (!this.consume('(')) return null;
    const values: string[] = [];
    if (this.consume(')')) return values;
    for (;;) {
      const value = this.readQuoted("'");
      if (value === null) return null;
      values.push(value);
      if (this.consume(',')) continue;
      if (this.consume(')')) return values;
      return null;
    }
  }

  private parseType(): DuckDBType | null {
    const first = this.readWord();
    if (!first) return null;
    const upper = first.toUpperCase();
    let node: DuckDBType;

    if ((upper === 'STRUCT' || upper === 'UNION') && this.peek() === '(') {
      const fields = this.parseFields();
      if (!fields) return null;
      node = upper === 'STRUCT' ? { kind: 'struct', fields } : { kind: 'union', fields };
    } else if (upper === 'MAP' && this.peek() === '(') {
      if (!this.consume('(')) return null;
      const key = this.parseType();
      if (!key || !this.consume(',')) return null;
      const value = this.parseType();
      if (!value || !this.consume(')')) return null;
      node = { kind: 'map', key, value };
    } else if (upper === 'ENUM' && this.peek() === '(') {
      const values = this.parseEnumValues();
      if (!values) return null;
      node = { kind: 'enum', values };
    } else {
      // Multi-word scalar names like "TIME WITH TIME ZONE" or "TIMESTAMP WITH TIME ZONE".
      const words = [upper];
      for (;;) {
        const next = this.peek();
        if (!next || next === '(' || next === '[' || next === ',' || next === ')') break;
        const word = this.readWord();
        if (!word) break;
        words.push(word.toUpperCase());
      }
      if (this.peek() === '(') {
        if (!this.skipBalancedParens()) return null;
      }
      node = { kind: 'scalar', name: words.join(' ') };
    }

    // Trailing list / fixed-size array modifiers: `[]`, `[3]`, `[][]`, etc.
    while (this.peek() === '[') {
      this.consume('[');
      if (this.consume(']')) {
        node = { kind: 'list', element: node };
      } else {
        const digits = this.readWord();
        if (!digits || !/^\d+$/.test(digits) || !this.consume(']')) return null;
        node = { kind: 'array', element: node, size: Number(digits) };
      }
    }

    return node;
  }
}

/** Parses a DuckDB `DESCRIBE` type string into an AST, or returns null if unrecognised. */
export function parseDuckDBType(type: string): DuckDBType | null {
  return new TypeParser(type).parse();
}

function containsHugeInt(node: DuckDBType): boolean {
  switch (node.kind) {
    case 'scalar':
      return node.name === 'HUGEINT' || node.name === 'UHUGEINT';
    case 'enum':
      return false;
    case 'list':
    case 'array':
      return containsHugeInt(node.element);
    case 'map':
      return containsHugeInt(node.key) || containsHugeInt(node.value);
    case 'struct':
    case 'union':
      return node.fields.some((f) => containsHugeInt(f.type));
  }
}

/** True when `type` is a top-level HUGEINT or UHUGEINT scalar. */
export function isTopLevelHugeInt(type: string): boolean {
  const parsed = parseDuckDBType(type);
  return parsed !== null && parsed.kind === 'scalar' && (parsed.name === 'HUGEINT' || parsed.name === 'UHUGEINT');
}

/** True when `type` contains a HUGEINT or UHUGEINT nested inside a LIST, ARRAY, STRUCT, MAP or UNION. */
export function hasNestedHugeInt(type: string): boolean {
  const parsed = parseDuckDBType(type);
  if (!parsed) return /\bU?HUGEINT\b/.test(type) && !/^U?HUGEINT$/.test(type.trim());
  if (parsed.kind === 'scalar') return false;
  return containsHugeInt(parsed);
}
