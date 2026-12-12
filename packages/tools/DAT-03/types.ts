/**
 * Column types for Data Studio: parsed from DuckDB's type names, printed for display
 * (the fixture notation: LIST<VARCHAR>, STRUCT<tag VARCHAR>, TIMESTAMPTZ) and as DuckDB SQL.
 * Pure: no engine, no DOM.
 */

export type TypeNode =
  | { kind: 'scalar'; name: string }
  | { kind: 'list'; element: TypeNode }
  | { kind: 'array'; element: TypeNode; size: number }
  | { kind: 'struct'; fields: StructField[] }
  | { kind: 'map'; key: TypeNode; value: TypeNode };

export interface StructField {
  name: string;
  type: TypeNode;
}

export const scalar = (name: string): TypeNode => ({ kind: 'scalar', name });
export const list = (element: TypeNode): TypeNode => ({ kind: 'list', element });
export const struct = (fields: StructField[]): TypeNode => ({ kind: 'struct', fields });

/** DuckDB spells some scalar types in words; Data Studio uses the short names. */
const SCALAR_ALIASES: Record<string, string> = {
  'TIMESTAMP WITH TIME ZONE': 'TIMESTAMPTZ',
  'TIME WITH TIME ZONE': 'TIMETZ',
};

class TypeParser {
  private pos = 0;
  constructor(private readonly text: string) {}

  parse(): TypeNode {
    const node = this.type();
    this.space();
    if (this.pos !== this.text.length) throw new Error(`Unexpected "${this.text.slice(this.pos)}" in type ${this.text}`);
    return node;
  }

  private space(): void {
    while (this.pos < this.text.length && /\s/.test(this.text[this.pos]!)) this.pos += 1;
  }

  private peek(s: string): boolean {
    return this.text.startsWith(s, this.pos);
  }

  private expect(s: string): void {
    this.space();
    if (!this.peek(s)) throw new Error(`Expected "${s}" at ${this.pos} in type ${this.text}`);
    this.pos += s.length;
  }

  private identifier(): string {
    this.space();
    if (this.peek('"')) {
      let out = '';
      this.pos += 1;
      for (;;) {
        if (this.pos >= this.text.length) throw new Error(`Unterminated name in type ${this.text}`);
        const ch = this.text[this.pos]!;
        if (ch === '"') {
          if (this.text[this.pos + 1] === '"') {
            out += '"';
            this.pos += 2;
            continue;
          }
          this.pos += 1;
          return out;
        }
        out += ch;
        this.pos += 1;
      }
    }
    const match = /^[^\s,()"[\]]+/.exec(this.text.slice(this.pos));
    if (!match) throw new Error(`Expected a name at ${this.pos} in type ${this.text}`);
    this.pos += match[0].length;
    return match[0];
  }

  /** Everything up to the matching close parenthesis, quotes respected. */
  private balanced(): string {
    const start = this.pos;
    let depth = 0;
    let quote: string | null = null;
    for (; this.pos < this.text.length; this.pos += 1) {
      const ch = this.text[this.pos]!;
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === "'" || ch === '"') quote = ch;
      else if (ch === '(') depth += 1;
      else if (ch === ')') {
        if (depth === 0) return this.text.slice(start, this.pos);
        depth -= 1;
      }
    }
    throw new Error(`Unbalanced parentheses in type ${this.text}`);
  }

  private type(): TypeNode {
    this.space();
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.text.slice(this.pos))?.[0];
    if (!word) throw new Error(`Expected a type at ${this.pos} in ${this.text}`);
    this.pos += word.length;
    const upper = word.toUpperCase();
    let node: TypeNode;
    if (upper === 'STRUCT' || upper === 'ROW') {
      this.expect('(');
      const fields: StructField[] = [];
      this.space();
      while (!this.peek(')')) {
        const name = this.identifier();
        const type = this.type();
        fields.push({ name, type });
        this.space();
        if (this.peek(',')) this.pos += 1;
        this.space();
      }
      this.expect(')');
      node = struct(fields);
    } else if (upper === 'MAP') {
      this.expect('(');
      const key = this.type();
      this.expect(',');
      const value = this.type();
      this.expect(')');
      node = { kind: 'map', key, value };
    } else {
      let name = upper;
      // Multi-word names: TIMESTAMP WITH TIME ZONE, DOUBLE PRECISION, ...
      for (;;) {
        const rest = /^\s+(WITH|TIME|ZONE|PRECISION|VARYING)\b/i.exec(this.text.slice(this.pos));
        if (!rest) break;
        name += ` ${rest[1]!.toUpperCase()}`;
        this.pos += rest[0].length;
      }
      this.space();
      if (this.peek('(')) {
        this.pos += 1;
        const args = this.balanced();
        this.pos += 1;
        name += `(${upper === 'DECIMAL' || upper === 'NUMERIC' ? args.replace(/\s+/g, '') : args})`;
      }
      node = scalar(SCALAR_ALIASES[name] ?? (name.startsWith('NUMERIC(') ? `DECIMAL${name.slice(7)}` : name));
    }
    // Suffixes: T[] is a list, T[3] a fixed-size array.
    for (;;) {
      this.space();
      const suffix = /^\[(\d*)\]/.exec(this.text.slice(this.pos));
      if (!suffix) return node;
      this.pos += suffix[0].length;
      node = suffix[1] ? { kind: 'array', element: node, size: Number(suffix[1]) } : list(node);
    }
  }
}

/** Parses a DuckDB type name, as DESCRIBE prints it. */
export function parseDuckType(text: string): TypeNode {
  return new TypeParser(text).parse();
}

/** parseDuckType, or undefined for a name it can't read: the caller then shows values without their type. */
export function tryParseDuckType(text: string): TypeNode | undefined {
  try {
    return parseDuckType(text);
  } catch {
    return undefined;
  }
}

const SIMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function displayName(name: string): string {
  return SIMPLE_NAME.test(name) ? name : `"${name.replaceAll('"', '""')}"`;
}

/** The fixture notation: LIST<VARCHAR>, STRUCT<tag VARCHAR>, MAP<VARCHAR, BIGINT>. */
export function displayType(node: TypeNode): string {
  switch (node.kind) {
    case 'scalar':
      return node.name;
    case 'list':
      return `LIST<${displayType(node.element)}>`;
    case 'array':
      return `ARRAY<${displayType(node.element)}, ${node.size}>`;
    case 'struct':
      return `STRUCT<${node.fields.map((f) => `${displayName(f.name)} ${displayType(f.type)}`).join(', ')}>`;
    case 'map':
      return `MAP<${displayType(node.key)}, ${displayType(node.value)}>`;
  }
}

/** Double-quotes an SQL identifier for DuckDB: every name is quoted, embedded quotes doubled. */
export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Quotes an SQL string literal. */
export function sqlString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** DuckDB SQL for a type, for read_csv/read_json `columns`. Struct field names are always quoted. */
export function duckSql(node: TypeNode): string {
  switch (node.kind) {
    case 'scalar':
      return node.name;
    case 'list':
      return `${duckSql(node.element)}[]`;
    case 'array':
      return `${duckSql(node.element)}[${node.size}]`;
    case 'struct':
      return `STRUCT(${node.fields.map((f) => `${quoteIdent(f.name)} ${duckSql(f.type)}`).join(', ')})`;
    case 'map':
      return `MAP(${duckSql(node.key)}, ${duckSql(node.value)})`;
  }
}

/** True for LIST, ARRAY, STRUCT and MAP. */
export function isNested(node: TypeNode): boolean {
  return node.kind !== 'scalar';
}

/** The scalar type's base name: DECIMAL(10,2) → DECIMAL. */
export function baseName(node: TypeNode): string {
  return node.kind === 'scalar' ? node.name.replace(/\(.*$/, '') : node.kind.toUpperCase();
}

/** DECIMAL(p,s) → { precision, scale }; anything else → null. */
export function decimalParams(node: TypeNode): { precision: number; scale: number } | null {
  if (node.kind !== 'scalar') return null;
  const m = /^DECIMAL\((\d+),(\d+)\)$/.exec(node.name);
  return m ? { precision: Number(m[1]), scale: Number(m[2]) } : null;
}
