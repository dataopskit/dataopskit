import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { decimalKey } from '@dataopskit/config-io/decimal';
import { ConfigParseError } from '@dataopskit/config-io/types';
import { parseYamlDocuments } from '@dataopskit/config-io/yaml-io';
import { parse as parseYaml } from 'yaml';
import { convertConfig, MAX_INPUT_BYTES, utf8Bytes } from './logic.ts';
import { hasTomlComments } from './toml-io.ts';
import { swe07Tool } from './tool.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');

describe('SWE-07 YAML, JSON & TOML Converter', () => {
  it('runs the bundled sample and surfaces all expected conversion warnings', () => {
    const res = convertConfig(swe07Tool.sample.input, swe07Tool.sample.options);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.output.sourceFormat).toBe('yaml');
    expect(res.output.targetFormat).toBe('json');
    expect(res.output.autoDetected).toBe(true);
    // Exact 19-digit integer preserved verbatim
    expect(res.output.formatted).toContain('"account_id": 9007199254740993123');
    // Unquoted YAML 1.1 words stay strings under YAML 1.2 Core Schema
    expect(res.output.formatted).toContain('"feature_flag": "on"');
    expect(res.output.formatted).toContain('"region": "NO"');
    // Anchor expanded into service.runtime
    expect(res.output.formatted).toContain('"timeout_seconds": 30');
    // Non-string key 200 converted to "200"
    expect(res.output.formatted).toContain('"200": "ok"');

    const codes = res.diagnostics.map((d) => d.code);
    expect(codes).toContain('COMMENTS_DROPPED');
    expect(codes).toContain('ANCHORS_EXPANDED');
    expect(codes).toContain('NON_STRING_KEYS');
    expect(codes).toContain('YAML_11_BOOLEANS');
    expect(codes).toContain('LARGE_INTEGER_JSON');
  });

  it('expands YAML anchors/aliases, converts non-string keys, and flags comments', () => {
    const res = convertConfig(
      { text: fixture('anchors.yaml') },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const parsed = JSON.parse(res.output.formatted) as Record<string, Record<string, unknown>>;
    expect(parsed.ingest?.primary).toEqual({ retries: 3, timeout: 60 });
    expect(parsed.ingest?.secondary).toEqual({ retries: 3, timeout: 60 });
    expect(parsed.ingest?.['200']).toBe('ok');
    expect(parsed.ingest?.['true']).toBe('enabled');

    const codes = res.diagnostics.map((d) => d.code);
    expect(codes).toEqual(
      expect.arrayContaining(['COMMENTS_DROPPED', 'ANCHORS_EXPANDED', 'NON_STRING_KEYS']),
    );
  });

  it('blocks billion-laughs YAML alias expansion bombs with ALIAS_LIMIT', () => {
    const res = convertConfig(
      { text: fixture('billion-laughs.yaml') },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.diagnostics[0]?.code).toBe('ALIAS_LIMIT');
  });

  describe('bounds how much a small input can grow', () => {
    const MIB = 1024 * 1024;
    const aliases = (count: number, name = 'a') => Array.from({ length: count }, () => `- *${name}`).join('\n');
    const convert = (text: string, targetFormat: 'yaml' | 'json' | 'toml', sourceFormat: 'auto' | 'yaml' | 'json' = 'auto') =>
      convertConfig({ text }, { sourceFormat, targetFormat, indent: 4 });
    const code = (res: ReturnType<typeof convertConfig>) => (res.ok ? 'ok' : res.diagnostics.map((d) => d.code).join());
    const readCode = (text: string) => {
      try {
        parseYamlDocuments(text);
        return 'ok';
      } catch (err) {
        return err instanceof ConfigParseError ? err.code : String(err);
      }
    };

    it('stops when aliases add more than 8 MiB of text, wherever the text is', () => {
      const big = 'x'.repeat(900 * 1024);
      const inputs: Record<string, string> = {
        value: `- &a ${big}\n${aliases(99)}`,
        'mapping key': `- &a {${big}: 1}\n${aliases(99)}`,
        'list used as a key': `- &a ${big}\n- ? [${Array(20).fill('*a').join(', ')}]\n  : 1`,
        'aliases of aliases': `- &a ${'x'.repeat(200 * 1024)}\n- &b [${Array(9).fill('*a').join(', ')}]\n${aliases(8, 'b')}`,
        'across documents': Array.from({ length: 10 }, () => `- &a ${'x'.repeat(90 * 1024)}\n${aliases(10)}`).join('\n---\n'),
        'flow YAML that looks like JSON': `[&a "${big}", ${Array(20).fill('*a').join(', ')}]`,
      };
      for (const [name, text] of Object.entries(inputs)) {
        expect(utf8Bytes(text), name).toBeLessThanOrEqual(MIB);
        for (const target of ['json', 'yaml', 'toml'] as const) expect(code(convert(text, target)), `${name} to ${target}`).toBe('EXPANSION_LIMIT');
      }
      const res = convert(inputs.value!, 'json');
      if (!res.ok) expect(res.diagnostics[0]?.message).toMatch(/^Line \d+, column 3: .*8 MiB/);
    });

    it('counts UTF-8 bytes: exactly 8 MiB of alias text is read, one byte more is not', () => {
      // 64 aliases of 128 KiB. The anchor's own text is part of the input, so it doesn't count.
      const list = (text: string) => `- &a "${text}"\n- &one y\n${aliases(64)}`;
      for (const [char, bytes] of [['x', 1], ['é', 2], ['好', 3], ['😀', 4]] as const) {
        const units = Math.floor((128 * 1024) / bytes);
        const text = char.repeat(units) + 'x'.repeat(128 * 1024 - units * bytes);
        expect(utf8Bytes(text)).toBe(128 * 1024);
        expect(readCode(list(text)), char).toBe('ok');
        expect(readCode(`${list(text)}\n- *one`), char).toBe('EXPANSION_LIMIT');
      }
      // Numbers count by their digits, like text.
      expect(readCode(`- &a ${'7'.repeat(128 * 1024)}\n- &one 1\n${aliases(64)}\n- *one`)).toBe('EXPANSION_LIMIT');
    });

    it('refuses output over 8 MiB when no alias is involved', () => {
      const deep = `${'['.repeat(120)}${Array(190_000).fill('1').join(',')}${']'.repeat(120)}`;
      expect(code(convert(deep, 'json', 'json'))).toBe('OUTPUT_LIMIT');
      expect(code(convert(deep, 'yaml', 'json'))).toBe('OUTPUT_LIMIT');
      // TOML writes a table's whole path again for each table under it.
      const tables = (count: number, key: number) =>
        JSON.stringify({ ['k'.repeat(key)]: Object.fromEntries(Array.from({ length: count }, (_, i) => [`t${i}`, { a: 1 }])) });
      expect(code(convert(tables(5000, 20_000), 'toml'))).toBe('OUTPUT_LIMIT');
      // Too long for a string at all: the same answer, not the engine's own message.
      expect(code(convert(tables(20_000, 400_000), 'toml'))).toBe('OUTPUT_LIMIT');
      expect(code(convert(tables(5000, 20_000), 'json'))).toBe('ok');
      // A key that reads like that message is not mistaken for it.
      expect(code(convert('{"out of memory": null}', 'toml'))).toBe('TOML_NULL_UNSUPPORTED');
    });

    it('allows output of exactly 8 MiB, counted in UTF-8 bytes', () => {
      // Each of 100 items is written on its own line, so padding the last one sets the size exactly.
      const doc = (pad: number, char: string) => {
        const item = char.repeat(Math.floor((80 * 1024) / utf8Bytes(char)));
        return `- &a ${item}\n${aliases(98)}\n- ${'z'.repeat(pad)}`;
      };
      for (const char of ['x', '好']) {
        const base = convert(doc(1, char), 'yaml');
        if (!base.ok) throw new Error(code(base));
        const pad = 1 + 8 * MIB - base.output.outputBytes;
        const exact = convert(doc(pad, char), 'yaml');
        expect(exact.ok && exact.output.outputBytes, char).toBe(8 * MIB);
        expect(code(convert(doc(pad + 1, char), 'yaml')), char).toBe('OUTPUT_LIMIT');
      }
    });

    it('still converts a full 1 MiB file, compact or with ordinary aliases', () => {
      const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ id: i, name: `row ${i}`, tags: ['a', 'b'], on: true }));
      const compact = JSON.stringify({ spec: { items: rows(17_500) } });
      expect(utf8Bytes(compact)).toBeGreaterThan(0.85 * MIB);
      for (const target of ['json', 'yaml', 'toml'] as const) expect(code(convert(compact, target)), target).toBe('ok');
      const shared = `base: &base\n${Array.from({ length: 200 }, (_, i) => `  key_${i}: value ${i}`).join('\n')}\nservices:\n${Array.from({ length: 100 }, (_, i) => `  s${i}: *base`).join('\n')}`;
      for (const target of ['json', 'yaml', 'toml'] as const) expect(code(convert(shared, target)), target).toBe('ok');
    });
  });

  it('wraps multi-document YAML into a JSON array with a warning, and rejects it for TOML', () => {
    const yaml = fixture('multi-doc.yaml');
    const toJson = convertConfig(
      { text: yaml },
      { sourceFormat: 'auto', targetFormat: 'json', indent: 2 },
    );
    expect(toJson.ok).toBe(true);
    if (toJson.ok) {
      expect(toJson.output.documentCount).toBe(2);
      expect(toJson.diagnostics.map((d) => d.code)).toContain('MULTI_DOC_WRAPPED');
      const parsed = JSON.parse(toJson.output.formatted) as Array<{ kind: string }>;
      expect(parsed).toHaveLength(2);
      expect(parsed[0]?.kind).toBe('ConfigMap');
      expect(parsed[1]?.kind).toBe('Service');
    }

    const toToml = convertConfig(
      { text: yaml },
      { sourceFormat: 'yaml', targetFormat: 'toml', indent: 2 },
    );
    expect(toToml.ok).toBe(false);
    if (!toToml.ok) {
      expect(toToml.diagnostics[0]?.code).toBe('MULTI_DOC_TOML_UNSUPPORTED');
    }
  });

  it('keeps 19-digit integers exact across JSON -> YAML -> TOML -> JSON round-trips', () => {
    const rawJson = fixture('large-integers.json');

    // JSON -> YAML
    const toYaml = convertConfig(
      { text: rawJson },
      { sourceFormat: 'auto', targetFormat: 'yaml', indent: 2 },
    );
    expect(toYaml.ok).toBe(true);
    if (!toYaml.ok) return;
    expect(toYaml.output.sourceFormat).toBe('json');
    expect(toYaml.output.formatted).toContain('account_id: 9007199254740993123');
    expect(toYaml.output.formatted).toContain('other_id: 9007199254740993124');
    expect(toYaml.output.formatted).toContain('min_int64: -9223372036854775808');

    // YAML -> TOML
    const toToml = convertConfig(
      { text: toYaml.output.formatted },
      { sourceFormat: 'yaml', targetFormat: 'toml', indent: 2 },
    );
    expect(toToml.ok).toBe(true);
    if (!toToml.ok) return;
    expect(toToml.output.formatted).toContain('account_id = 9007199254740993123');
    expect(toToml.output.formatted).toContain('other_id = 9007199254740993124');
    expect(toToml.output.formatted).toContain('min_int64 = -9223372036854775808');

    // TOML -> JSON
    const backToJson = convertConfig(
      { text: toToml.output.formatted },
      { sourceFormat: 'auto', targetFormat: 'json', indent: 2 },
    );
    expect(backToJson.ok).toBe(true);
    if (!backToJson.ok) return;
    expect(backToJson.output.sourceFormat).toBe('toml');
    expect(backToJson.output.formatted).toContain('"account_id": 9007199254740993123');
    expect(backToJson.output.formatted).toContain('"other_id": 9007199254740993124');
    expect(backToJson.output.formatted).toContain('"min_int64": -9223372036854775808');
    expect(backToJson.diagnostics.map((d) => d.code)).toContain('LARGE_INTEGER_JSON');
  });

  it('rejects integers outside TOML 1.0 signed 64-bit range when writing TOML', () => {
    const res = convertConfig(
      { text: '{"huge": 99999999999999999999999}' },
      { sourceFormat: 'json', targetFormat: 'toml', indent: 2 },
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.diagnostics[0]?.code).toBe('TOML_INT64_OUT_OF_RANGE');
  });

  it('keeps unquoted yes/no/on/off as strings, warns, and quotes them when writing YAML', () => {
    const raw = fixture('yaml11-booleans.yaml');
    const toJson = convertConfig(
      { text: raw },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(toJson.ok).toBe(true);
    if (!toJson.ok) return;
    const parsed = JSON.parse(toJson.output.formatted) as Record<string, unknown>;
    expect(parsed).toEqual({
      country: 'NO',
      enabled: 'yes',
      disabled: 'off',
      active: 'on',
      explicit_string: 'yes',
      explicit_bool: true,
    });
    const warn = toJson.diagnostics.find((d) => d.code === 'YAML_11_BOOLEANS');
    expect(warn).toBeDefined();
    expect(warn?.message).toContain('"NO"');
    expect(warn?.message).toContain('"yes"');
    expect(warn?.message).toContain('"off"');
    expect(warn?.message).toContain('"on"');
    // Line 5 ("yes") was already quoted and must not be flagged as unquoted
    expect(warn?.message).not.toContain('line 5');

    // Converting JSON back to YAML quotes yes/no/on/off so PyYAML reads them as strings
    const toYaml = convertConfig(
      { text: toJson.output.formatted },
      { sourceFormat: 'json', targetFormat: 'yaml', indent: 2 },
    );
    expect(toYaml.ok).toBe(true);
    if (!toYaml.ok) return;
    expect(toYaml.output.formatted).toContain('country: "NO"');
    expect(toYaml.output.formatted).toContain('enabled: "yes"');
  });

  describe('text that YAML 1.1 readers take for another type', () => {
    const toYaml = (value: unknown) => {
      const r = convertConfig({ text: JSON.stringify(value) }, { sourceFormat: 'json', targetFormat: 'yaml', indent: 2 });
      if (!r.ok) throw new Error(r.diagnostics[0]?.message);
      return r.output.formatted;
    };

    // Each was read back as a number, date or boolean, or refused, by PyYAML 6.0 or ruamel.yaml in 1.1 mode.
    it.each([
      '12:30:45', '10:30', '190:20:30.15', '-1:30', '10:11:22:33:44:55',
      '1_000', '1_000.5', '+1_0', '0b101', '-0b1_0', '0x_1F', '1._5', '.5_0',
      '2024-01-01', '2024-13-45', '2024-01-01T10:00:00Z', '2024-1-1 1:00:00.5 +05:30',
      'y', 'N', '=',
    ])('quotes %s as a value, a list item and a key', (text) => {
      const out = toYaml({ value: text, list: [text], [text]: 'x' });
      expect(out).toBe(`value: "${text}"\nlist:\n  - "${text}"\n"${text}": x\n`);
      // The same file under 1.1 rules, then under this tool's own reader.
      expect(parseYaml(out, { version: '1.1' })).toEqual({ value: text, list: [text], [text]: 'x' });
      expect(parseYamlDocuments(out).documents[0]).toEqual(new Map<string, unknown>([['value', text], ['list', [text]], [text, 'x']]));
    });

    it('leaves ordinary text, numbers, booleans and null unquoted', () => {
      const text = ['1.2.3', '10.0.0.1', 'v1_0', '1:60', '2024-01', '12:30 pm', 'us-east-1', 'yesterday', 'a_1', '_1'];
      expect(toYaml(text)).toBe(text.map((t) => `- ${t}\n`).join(''));
      expect(toYaml([1000, -5, 1.5, true, null])).toBe('- 1000\n- -5\n- 1.5\n- true\n- null\n');
    });

    it('keeps a merge key working and quotes the same characters as a value', () => {
      expect(toYaml({ '<<': { a: 1 }, b: '<<' })).toBe('<<:\n  a: 1\nb: "<<"\n');
    });

    it('says when it quotes a value that was unquoted in the YAML input', () => {
      const convert = (text: string, targetFormat: 'yaml' | 'json') => {
        const r = convertConfig({ text }, { sourceFormat: 'yaml', targetFormat, indent: 2 });
        return r.diagnostics.find((d) => d.code === 'YAML_11_TYPES')?.message;
      };
      const input = 'name: a\nstart: 2024-01-01\n10:30: open\nquoted: "2024-01-01"\n';
      expect(convert(input, 'yaml')).toMatch(/^2 unquoted values .* are now quoted \(first on line 2\)/);
      expect(convert('start: 2024-01-01\n', 'yaml')).toMatch(/^1 unquoted value .* is now quoted \(line 1\)/);
      // JSON text has quotes anyway, and quoted input changes nothing.
      expect(convert(input, 'json')).toBeUndefined();
      expect(convert('start: "2024-01-01"\nsize: 1000\n', 'yaml')).toBeUndefined();
    });

    it('checks long text that almost matches without slowing down', () => {
      const n = 900_000;
      const started = performance.now();
      for (const t of ['1'.repeat(n) + 'x', '_'.repeat(n), '1:1'.repeat(n / 3) + 'x', '2024-01-01' + ' '.repeat(n) + 'x']) toYaml([t]);
      expect(performance.now() - started).toBeLessThan(5_000);
    });
  });

  it('converts TOML datetimes and inline tables to JSON/YAML with explicit warnings', () => {
    const raw = fixture('toml-datetimes-inline.toml');
    const toJson = convertConfig(
      { text: raw },
      { sourceFormat: 'auto', targetFormat: 'json', indent: 2 },
    );
    expect(toJson.ok).toBe(true);
    if (!toJson.ok) return;
    expect(toJson.output.sourceFormat).toBe('toml');
    expect(toJson.output.formatted).toContain('"big_id": 9007199254740993123');
    expect(toJson.output.formatted).toContain('"released_at": "2026-12-18T14:30:00.000Z"');
    expect(toJson.output.formatted).toContain('"release_date": "2026-12-18"');
    expect(toJson.output.formatted).toContain('"daily_cutoff": "06:15:00.000"');
    expect(toJson.output.formatted).toContain('"team": "platform"');
    expect(toJson.output.formatted).toContain('"color": "#ff0000"');

    const codes = toJson.diagnostics.map((d) => d.code);
    expect(codes).toContain('COMMENTS_DROPPED');
    expect(codes).toContain('TOML_DATES_TO_STRINGS');
    expect(codes).toContain('LARGE_INTEGER_JSON');

    // TOML string containing `#` without actual comments must NOT trigger COMMENTS_DROPPED
    expect(hasTomlComments('color = "#ff0000"\n')).toBe(false);
    expect(hasTomlComments('color = "#ff0000" # real comment\n')).toBe(true);
  });

  it('rejects null values and non-table roots when converting to TOML', () => {
    const withNulls = convertConfig(
      { text: fixture('nulls.yaml') },
      { sourceFormat: 'yaml', targetFormat: 'toml', indent: 2 },
    );
    expect(withNulls.ok).toBe(false);
    if (!withNulls.ok) {
      expect(withNulls.diagnostics[0]?.code).toBe('TOML_NULL_UNSUPPORTED');
      expect(withNulls.diagnostics[0]?.message).toContain('$.database.replica_host');
    }

    const arrayRoot = convertConfig(
      { text: fixture('non-table-root.json') },
      { sourceFormat: 'json', targetFormat: 'toml', indent: 2 },
    );
    expect(arrayRoot.ok).toBe(false);
    if (!arrayRoot.ok) {
      expect(arrayRoot.diagnostics[0]?.code).toBe('TOML_ROOT_TABLE_REQUIRED');
    }

    const scalarRoot = convertConfig(
      { text: '"just a string"' },
      { sourceFormat: 'json', targetFormat: 'toml', indent: 2 },
    );
    expect(scalarRoot.ok).toBe(false);
    if (!scalarRoot.ok) {
      expect(scalarRoot.diagnostics[0]?.code).toBe('TOML_ROOT_TABLE_REQUIRED');
    }
  });

  it('rejects duplicate keys in JSON, YAML, and TOML with line and column numbers', () => {
    for (const [file, fmt] of [
      ['duplicate-keys.json', 'json'],
      ['duplicate-keys.yaml', 'yaml'],
      ['duplicate-keys.toml', 'toml'],
    ] as const) {
      const res = convertConfig(
        { text: fixture(file) },
        { sourceFormat: fmt, targetFormat: 'json', indent: 2 },
      );
      expect(res.ok, `${file} must fail`).toBe(false);
      if (!res.ok) {
        expect(res.diagnostics[0]?.code).toBe('DUPLICATE_KEY');
        expect(res.diagnostics[0]?.message).toMatch(/Line \d+, column \d+/);
      }
    }

    // Auto-detect on duplicate TOML keys must still report DUPLICATE_KEY (not swallow as YAML string)
    const autoTomlDup = convertConfig(
      { text: fixture('duplicate-keys.toml') },
      { sourceFormat: 'auto', targetFormat: 'json', indent: 2 },
    );
    expect(autoTomlDup.ok).toBe(false);
    if (!autoTomlDup.ok) {
      expect(autoTomlDup.diagnostics[0]?.code).toBe('DUPLICATE_KEY');
    }

    // YAML non-string key colliding with string key (1 and "1")
    const collision = convertConfig(
      { text: '1: first\n"1": second\n' },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(collision.ok).toBe(false);
    if (!collision.ok) {
      expect(collision.diagnostics[0]?.code).toBe('DUPLICATE_KEY');
    }
  });

  it('rejects custom YAML tags and reports line/column for invalid syntax', () => {
    const customTag = convertConfig(
      { text: 'cmd: !!python/object/apply:os.system ["id"]\n' },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(customTag.ok).toBe(false);
    if (!customTag.ok) {
      expect(customTag.diagnostics[0]?.code).toBe('UNSUPPORTED_YAML_TAG');
    }

    const invalidYaml = convertConfig(
      { text: fixture('invalid-yaml.yaml') },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(invalidYaml.ok).toBe(false);
    if (!invalidYaml.ok) {
      expect(invalidYaml.diagnostics[0]?.code).toBe('INVALID_YAML');
      expect(invalidYaml.diagnostics[0]?.message).toMatch(/Line \d+, column \d+/);
    }

    const invalidJson = convertConfig(
      { text: '{"a": 1,}' },
      { sourceFormat: 'json', targetFormat: 'yaml', indent: 2 },
    );
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) {
      expect(invalidJson.diagnostics[0]?.code).toBe('INVALID_JSON');
      expect(invalidJson.diagnostics[0]?.message).toMatch(/Line 1, column 9/);
    }
  });

  it('keeps __proto__ keys harmless and enforces the 1 MiB input limit', () => {
    const proto = convertConfig(
      { text: '{"__proto__": {"admin": true}, "ok": 1}' },
      { sourceFormat: 'json', targetFormat: 'toml', indent: 2 },
    );
    expect(proto.ok).toBe(true);
    if (proto.ok) {
      expect(proto.output.formatted).toContain('ok = 1');
      expect(proto.output.formatted).toContain('[__proto__]');
    }
    expect(({} as { admin?: boolean }).admin).toBeUndefined();

    const tooBig = convertConfig(
      { text: 'a: "' + 'x'.repeat(MAX_INPUT_BYTES + 10) + '"' },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) {
      expect(tooBig.diagnostics[0]?.code).toBe('INPUT_LIMIT');
    }
  });

  it('resolves YAML aliases to the most recent preceding anchor and rejects forward or cyclic aliases', () => {
    // Reused anchor name: b must resolve to "first", d to "second".
    const reused = convertConfig(
      { text: 'a: &x first\nb: *x\nc: &x second\nd: *x\n' },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(reused.ok).toBe(true);
    if (reused.ok) {
      expect(JSON.parse(reused.output.formatted)).toEqual({
        a: 'first',
        b: 'first',
        c: 'second',
        d: 'second',
      });
    }

    // Alias inside an anchored container keeps its parse-time binding even if anchor name is reused later.
    const nested = convertConfig(
      { text: 'a: &x 1\nb: &y [*x]\nc: &x 2\nd: *y\n' },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(nested.ok).toBe(true);
    if (nested.ok) {
      expect(JSON.parse(nested.output.formatted)).toEqual({
        a: 1,
        b: [1],
        c: 2,
        d: [1],
      });
    }

    // Forward reference must be rejected.
    const forward = convertConfig(
      { text: 'a: *x\nb: &x hi\n' },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(forward.ok).toBe(false);
    if (!forward.ok) {
      expect(forward.diagnostics[0]?.code).toBe('INVALID_YAML');
    }

    // Cyclic self-reference must be rejected cleanly with ALIAS_LIMIT.
    const cyclic = convertConfig(
      { text: 'a: &x [1, *x]\n' },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(cyclic.ok).toBe(false);
    if (!cyclic.ok) {
      expect(cyclic.diagnostics[0]?.code).toBe('ALIAS_LIMIT');
    }
  });

  it('warns explicitly when TOML sub-millisecond fractional seconds are truncated, including TOML -> TOML', () => {
    const subMs = 't = 2024-07-07T12:34:56.123456+05:30\n';

    const toToml = convertConfig({ text: subMs }, { sourceFormat: 'toml', targetFormat: 'toml', indent: 2 });
    expect(toToml.ok).toBe(true);
    if (toToml.ok) {
      expect(toToml.diagnostics.map((d) => d.code)).toContain('TOML_FRACTIONAL_SECONDS_TRUNCATED');
      expect(toToml.diagnostics[0]?.message).toContain('2024-07-07T12:34:56.123456+05:30');
    }

    const toJson = convertConfig({ text: subMs }, { sourceFormat: 'toml', targetFormat: 'json', indent: 2 });
    expect(toJson.ok).toBe(true);
    if (toJson.ok) {
      const codes = toJson.diagnostics.map((d) => d.code);
      expect(codes).toContain('TOML_DATES_TO_STRINGS');
      expect(codes).toContain('TOML_FRACTIONAL_SECONDS_TRUNCATED');
    }

    // 3-digit millisecond precision or timestamps inside strings/comments must NOT trigger truncation warning.
    const msOnly = 't = 2024-07-07T12:34:56.123+05:30\nnote = "2024-07-07T12:34:56.123456+05:30"\n';
    const clean = convertConfig({ text: msOnly }, { sourceFormat: 'toml', targetFormat: 'toml', indent: 2 });
    expect(clean.ok).toBe(true);
    if (clean.ok) {
      expect(clean.diagnostics.map((d) => d.code)).not.toContain('TOML_FRACTIONAL_SECONDS_TRUNCATED');
    }
  });

  it('preserves integral floats (1.0, 0.0) as floats alongside real integers across TOML, YAML, and JSON', () => {
    const tomlIn = 'f = 1.0\nz = 0.0\ni = 1\n';

    // TOML -> TOML
    const tomlToToml = convertConfig({ text: tomlIn }, { sourceFormat: 'toml', targetFormat: 'toml', indent: 2 });
    expect(tomlToToml.ok).toBe(true);
    if (!tomlToToml.ok) return;
    expect(tomlToToml.output.formatted).toContain('f = 1.0');
    expect(tomlToToml.output.formatted).toContain('z = 0.0');
    expect(tomlToToml.output.formatted).toMatch(/^i = 1$/m);

    // TOML -> YAML
    const tomlToYaml = convertConfig({ text: tomlIn }, { sourceFormat: 'toml', targetFormat: 'yaml', indent: 2 });
    expect(tomlToYaml.ok).toBe(true);
    if (!tomlToYaml.ok) return;
    expect(tomlToYaml.output.formatted).toContain('f: 1.0');
    expect(tomlToYaml.output.formatted).toContain('z: 0.0');
    expect(tomlToYaml.output.formatted).toMatch(/^i: 1$/m);

    // YAML -> YAML
    const yamlToYaml = convertConfig(
      { text: tomlToYaml.output.formatted },
      { sourceFormat: 'yaml', targetFormat: 'yaml', indent: 2 },
    );
    expect(yamlToYaml.ok).toBe(true);
    if (!yamlToYaml.ok) return;
    expect(yamlToYaml.output.formatted).toContain('f: 1.0');
    expect(yamlToYaml.output.formatted).toMatch(/^i: 1$/m);

    // YAML -> JSON -> TOML round-trip keeps f=1.0 as float and i=1 as int
    const yamlToJson = convertConfig(
      { text: yamlToYaml.output.formatted },
      { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 },
    );
    expect(yamlToJson.ok).toBe(true);
    if (!yamlToJson.ok) return;
    expect(yamlToJson.output.formatted).toContain('"f": 1.0');
    expect(yamlToJson.output.formatted).toContain('"z": 0.0');
    expect(yamlToJson.output.formatted).toMatch(/"i": 1\s*$/m);

    const jsonToToml = convertConfig(
      { text: yamlToJson.output.formatted },
      { sourceFormat: 'json', targetFormat: 'toml', indent: 2 },
    );
    expect(jsonToToml.ok).toBe(true);
    if (!jsonToToml.ok) return;
    expect(jsonToToml.output.formatted).toContain('f = 1.0');
    expect(jsonToToml.output.formatted).toContain('z = 0.0');
    expect(jsonToToml.output.formatted).toMatch(/^i = 1$/m);
  });

  describe('auto-detect on text that is nearly JSON', () => {
    const auto = (text: string, targetFormat: 'json' | 'yaml' | 'toml' = 'json') =>
      convertConfig({ text }, { sourceFormat: 'auto', targetFormat, indent: 2 });
    const warning = (text: string) => {
      const res = auto(text);
      expect(res.ok, text).toBe(true);
      return res.diagnostics.find((d) => d.code === 'JSON_READ_AS_YAML');
    };

    // What YAML makes of each one, worked out by hand. The value is why the warning matters.
    it.each([
      ['a misspelt word', '{"a": tru}', { a: 'tru' }, 'Line 1, column 7'],
      ['a line comment before a key', '{\n  // note\n  "a": 1\n}', { '// note "a"': 1 }, 'Line 2, column 3'],
      ['a line comment after a value', '{\r\n  "a": 1, // note\r\n  "b": 2\r\n}', { a: 1, '// note "b"': 2 }, 'Line 2, column 11'],
      ['a block comment', '{ /* note */ "a": 1 }', { '/* note */ "a"': 1 }, 'Line 1, column 3'],
      ['a comment before the document', '/* note */ {"a": 1}', { '/* note */ {"a"': '1}' }, 'Line 1, column 1'],
      ['a comment after unquoted keys', '{a: 1, // note\n b: 2}', { a: 1, '// note b': 2 }, 'Line 1, column 2'],
      ['a # comment before the first key', '{ # note\n  "a": tru\n}', { a: 'tru' }, 'Line 1, column 3'],
      ['a leading zero', '{"zip": 007}', { zip: 7 }, 'Line 1, column 9'],
      ['Python words', '{"a": True, "b": None}', { a: true, b: 'None' }, 'Line 1, column 7'],
      ['a trailing comma', '[1, 2,]', [1, 2], 'Line 1, column 7'],
      ['a byte order mark first', '\uFEFF{"a": tru}', { a: 'tru' }, 'Line 1, column 7'],
    ])('warns about %s, with the JSON error and the format it used', (_name, text, value, where) => {
      const res = auto(text);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.output.sourceFormat).toBe('yaml');
      expect(JSON.parse(res.output.formatted)).toEqual(value);
      const found = res.diagnostics.filter((d) => d.code === 'JSON_READ_AS_YAML');
      expect(found).toHaveLength(1);
      expect(found[0]!.level).toBe('warning');
      expect(found[0]!.message).toContain(where);
      expect(found[0]!.message).toContain('YAML');
    });

    it('explains comments only when the text has them', () => {
      const comments = (text: string) => warning(text)!.message.includes('/* */');
      expect(comments('{\n  // note\n  "a": 1\n}')).toBe(true);
      expect(comments('{"a": tru}')).toBe(false);
      // Markers inside strings, URLs and YAML's own comments are not JSON comments.
      expect(comments('{"a": "x // y /* z */", "b": tru}')).toBe(false);
      expect(comments('{"a": "quote \\" // y", "b": tru}')).toBe(false);
      expect(comments('{"a": http://example.com/x}')).toBe(false);
      expect(comments('{"a": tru} # see // y')).toBe(false);
    });

    it.each([
      '{a: 1}',
      '{a: b, c: "d"}',
      '{a: http://example.com/x, b: [1, two]}',
      '{a: "x // y", b: \'/* z */\'}',
      "{a: it's fine, b: 1}",
      '{path: //server/share}',
      '{glob: /*, other: b}',
      '[/*, /api]',
      '{a: 1} # see // y',
      '{ # "quoted"\n a: 1}',
      '[a, b]',
      '[2026-12-01, 2026-12-02]',
      '[{a: 1}, {b: 2}]',
      'a: {"b": tru}',
      'url: http://example.com // y',
    ])('stays quiet for ordinary YAML: %s', (text) => {
      expect(warning(text)).toBeUndefined();
    });

    it('stays quiet for valid JSON and for TOML tables with quoted names', () => {
      for (const text of ['{"a": "http://x.com/*b*/ // c"}', '["//", "/* */"]', '\uFEFF{"a": 1}']) {
        const res = auto(text);
        expect(res.ok && res.output.sourceFormat, text).toBe('json');
        expect(res.diagnostics, text).toEqual([]);
      }
      for (const text of ['["a"]\nb = 1', '["a b"]\nb = 1', '[tool."x"]\nb = 1']) {
        const res = auto(text);
        expect(res.ok && res.output.sourceFormat, text).toBe('toml');
        expect(res.diagnostics, text).toEqual([]);
      }
    });

    it('respects an explicit choice: YAML converts without the warning, JSON is refused', () => {
      const text = '{"a": tru}';
      const yaml = convertConfig({ text }, { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 });
      expect(yaml.ok && JSON.parse(yaml.output.formatted)).toEqual({ a: 'tru' });
      expect(yaml.diagnostics).toEqual([]);
      const json = convertConfig({ text }, { sourceFormat: 'json', targetFormat: 'yaml', indent: 2 });
      expect(json.ok).toBe(false);
      expect(json.diagnostics.map((d) => d.code)).toEqual(['INVALID_JSON']);
    });

    it('warns for every target format', () => {
      for (const target of ['json', 'yaml', 'toml'] as const) {
        const res = auto('{"a": tru}', target);
        expect(res.ok, target).toBe(true);
        expect(res.diagnostics.map((d) => d.code), target).toEqual(['JSON_READ_AS_YAML']);
      }
    });

    it('stays quick on 1 MB of text that never closes a comment, a string or a run of spaces', () => {
      const n = MAX_INPUT_BYTES - 100;
      const started = performance.now();
      for (const text of [
        `{a: 1, b: ${'/* '.repeat(n / 3)}}`,
        `{a: x"${'\\"'.repeat(n / 2)}}`,
        `{a: ${' '.repeat(n)}//}`,
        '/*'.repeat(n / 2),
      ]) auto(text);
      // Well under a second in practice; searching ahead from each "/*" took 40 seconds.
      expect(performance.now() - started).toBeLessThan(5_000);
    });

    it('reports the JSON error when a leading comment leaves nothing that parses', () => {
      const res = auto('// note\n{\n  "a": 1\n}');
      expect(res.ok).toBe(false);
      expect(res.diagnostics.map((d) => d.code)).toEqual(['INVALID_JSON']);
      expect(res.diagnostics[0]!.message).toContain('Line 1, column 1');
    });
  });

  describe('decimals that a 64-bit float changes', () => {
    const source = {
      yaml: (n: string) => `n: ${n}\n`,
      json: (n: string) => `{"n": ${n}}`,
      toml: (n: string) => `n = ${n}\n`,
    };
    type Format = keyof typeof source;
    const formats = ['yaml', 'json', 'toml'] as const;
    const convert = (n: string, from: Format, to: Format) => {
      const result = convertConfig({ text: source[from](n) }, { sourceFormat: from, targetFormat: to, indent: 2 });
      if (!result.ok) throw new Error(result.diagnostics[0]!.message);
      return {
        written: result.output.formatted.match(/n"?\s*[:=]\s*(\S+)/)![1]!,
        codes: result.diagnostics.map((d) => d.code),
        message: result.diagnostics[0]?.message ?? '',
      };
    };

    it('keeps every digit in JSON and YAML output, and says a reader may change them', () => {
      for (const from of ['yaml', 'json'] as const)
        for (const to of ['yaml', 'json'] as const)
          for (const n of ['9007199254740993.0', '-9007199254740993.0', '0.1234567890123456789', '1e-400', '123456789012345678901.5e-3']) {
            const { written, codes, message } = convert(n, from, to);
            expect(written, `${from} to ${to}`).toBe(n);
            expect(codes, `${from} to ${to}`).toEqual(['LONG_DECIMAL']);
            expect(message).toContain(n);
          }
    });

    it('shows both values when TOML rounds one, on the way in or out', () => {
      for (const [from, to] of [['yaml', 'toml'], ['json', 'toml'], ['toml', 'json'], ['toml', 'yaml'], ['toml', 'toml']] as const) {
        const { written, codes, message } = convert('9007199254740993.0', from, to);
        expect(written, `${from} to ${to}`).toBe('9007199254740992.0');
        expect(codes, `${from} to ${to}`).toEqual(['TOML_FLOAT_ROUNDED']);
        expect(message).toContain('9007199254740993.0 → 9007199254740992.0');
      }
      expect(convert('1e400', 'yaml', 'toml').message).toContain('1e400 → inf');
      expect(convert('9_007_199_254_740_993.0', 'toml', 'json').message).toContain('9_007_199_254_740_993.0 → 9007199254740992.0');
    });

    it('leaves numbers that were already right as they were, with no warning', () => {
      for (const [n, written] of [['1.50', '1.5'], ['-1.0', '-1.0'], ['1e25', '1e+25'], ['0.1', '0.1'], ['1.7976931348623157e308', '1.7976931348623157e+308']] as const)
        for (const from of formats)
          for (const to of formats) expect(convert(n, from, to), `${n}: ${from} to ${to}`).toMatchObject({ written, codes: [] });
      // smol-toml writes a large whole number in full, which can change digits that JavaScript keeps.
      for (const from of formats) {
        expect(convert('1.234567890123e20', from, 'json')).toMatchObject({ written: '123456789012300000000.0', codes: [] });
        const toToml = convert('1.234567890123e20', from, 'toml');
        expect(decimalKey(toToml.written)).not.toBe(decimalKey('1.234567890123e20'));
        expect(toToml.codes, from).toEqual(['TOML_FLOAT_ROUNDED']);
      }
      // 2^60 fits a float exactly, but JavaScript prints it as 1152921504606847000. TOML output has every digit.
      for (const from of formats)
        expect(convert('1152921504606846976.0', from, 'toml')).toMatchObject({ written: '1152921504606846976.0', codes: [] });
    });

    it('writes YAML-only and long number forms as valid JSON', () => {
      for (const [n, written] of [
        ['+.12345678901234567890', '0.12345678901234567890'],
        ['-001234567890123456789.', '-1234567890123456789.0'],
        ['1234567890123456789.E+3', '1234567890123456789.0e+3'],
      ] as const) {
        expect(convert(n, 'yaml', 'json').written).toBe(written);
        expect(convert(n, 'yaml', 'yaml').written).toBe(written);
      }
    });

    it('never changes a value without a warning', () => {
      // A fixed sequence, so a failure repeats.
      let seed = 7;
      const next = (max: number) => (seed = (seed * 48271) % 2147483647) % max;
      for (let i = 0; i < 400; i++) {
        const digits = (count: number) => Array.from({ length: count }, () => next(10)).join('');
        const exponent = next(2) ? `e${next(2) ? '-' : ''}${next(next(2) ? 25 : 280)}` : '';
        const n = `${next(2) ? '-' : ''}${1 + next(9)}${digits(next(22))}.${digits(1 + next(22))}${exponent}`;
        for (const from of formats)
          for (const to of formats) {
            const { written, codes } = convert(n, from, to);
            const same = decimalKey(written) === decimalKey(n);
            if (from !== 'toml' && to !== 'toml') expect(same, `${n}: ${from} to ${to}`).toBe(true);
            else expect(codes, `${n}: ${from} to ${to}`).toEqual(same ? [] : ['TOML_FLOAT_ROUNDED']);
          }
      }
    });

    it('finds TOML decimals, but not in strings, comments, dates or dotted keys', () => {
      const text = 'a = "0.1234567890123456789" # 0.1234567890123456789\n1.1234567890123456789 = 1\nt = 07:32:00.123\n';
      const result = convertConfig({ text }, { sourceFormat: 'toml', targetFormat: 'json', indent: 2 });
      expect(result.diagnostics.map((d) => d.code)).not.toContain('TOML_FLOAT_ROUNDED');
      // A quoted key on the next line doesn't make the value before it a key.
      const beforeQuotedKey = convertConfig(
        { text: 'a = 0.1234567890123456789\n"b" = 1\n' },
        { sourceFormat: 'toml', targetFormat: 'json', indent: 2 },
      );
      expect(beforeQuotedKey.diagnostics.map((d) => d.code)).toEqual(['TOML_FLOAT_ROUNDED']);
      const warned = (text: string) =>
        convertConfig({ text }, { sourceFormat: 'toml', targetFormat: 'json', indent: 2 })
          .diagnostics.filter((d) => d.code === 'TOML_FLOAT_ROUNDED')
          .map((d) => d.message.match(/\S+ → \S+[^\s,:.]/g));
      // A bare key can look like a number, also with spaces around its dots, in a table header or in an inline table.
      for (const key of ['1e-400 . x = 2', '1e-400\t.\tx = 2', 'x . 1e-400 = 2', '"q" . 1e-400 = 2', 'a = { 1e-400 . x = 2 }',
        'a = { b = 1, 1e-400 . x = 2 }', '[1e-400]', '[ 1e-400 . x ]', '[[1e-400]]', 'a = "["\n1e-400 . x = 2', 'a = [ # [\n]\n[1e-400]',
        "a = '''\n[{'''\n1e-400 . x = 2", 'a = [{ b = [] }]\r\n1e-400 . x = 2']) {
        expect(warned(key), key).toEqual([]);
      }
      for (const value of ['a = 1e-400', 'x = [\n[1e-400]\n]', 'x = [\n  1,\n  1e-400\n]', 'x = [[1], 1e-400]', '[1e-401]\n1e-402 = 1e-400',
        'x = [{ 1e-401 = 1 }, 1e-400]', 'x = { 1e-401 = [2, 1e-400] }', 'x = { a = { b = 1 }, c = 1e-400 }', 'x = ["]", 1e-400]', 'x = [ # ]\n1e-400]']) {
        expect(warned(value), value).toEqual([['1e-400 → 0.0']]);
      }
      // Five keys can't push the one real change out of the examples.
      const keys = [1, 2, 3, 4, 5].map((n) => `1e-40${n} . k = ${n}\n`).join('');
      expect(warned(`${keys}real = 9007199254740993.0\n`)).toEqual([['9007199254740993.0 → 9007199254740992.0']]);
      const nested = convertConfig(
        { text: 'a = [\n  [0.1234567890123456789],\n  { b = 1e-400 },\n]\n' },
        { sourceFormat: 'toml', targetFormat: 'json', indent: 2 },
      );
      expect(nested.diagnostics[0]?.message).toMatch(/2 different numbers: 0\.1234567890123456789 → 0\.12345678901234568, 1e-400 → 0\.0/);
    });

    it('keeps the digits of a long decimal used as a YAML key', () => {
      const result = convertConfig({ text: '0.1234567890123456789: a\n' }, { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 });
      expect(result.ok && result.output.formatted).toContain('"0.1234567890123456789": "a"');
    });

    it('stays quick, and brief, with a number as long as the input limit', () => {
      const long = `0.${'123456789'.repeat(110_000)}`;
      for (const from of formats) {
        const started = performance.now();
        const { message } = convert(long, from, 'yaml');
        expect(performance.now() - started, from).toBeLessThan(2_000);
        expect(message.length).toBeLessThan(400);
      }
    });

    it('preserves -0.0 sign when converting to TOML', () => {
      const fromJson = convertConfig(
        { text: '{"z": -0.0, "arr": [-0.0, 0.0], "marker": "DATAOPSKIT_NEG_ZERO_0"}' },
        { sourceFormat: 'json', targetFormat: 'toml', indent: 2 },
      );
      expect(fromJson.ok).toBe(true);
      if (fromJson.ok) {
        expect(fromJson.output.formatted).toContain('z = -0.0');
        expect(fromJson.output.formatted).toContain('arr = [ -0.0, 0.0 ]');
        expect(fromJson.output.formatted).toContain('marker = "DATAOPSKIT_NEG_ZERO_0"');
      }

      const fromYaml = convertConfig({ text: 'z: -0.0\n' }, { sourceFormat: 'yaml', targetFormat: 'toml', indent: 2 });
      expect(fromYaml.ok && fromYaml.output.formatted).toContain('z = -0.0');

      const fromToml = convertConfig({ text: 'z = -0.0\n' }, { sourceFormat: 'toml', targetFormat: 'toml', indent: 2 });
      expect(fromToml.ok && fromToml.output.formatted).toContain('z = -0.0');
    });

    it('reports the depth-limit message for 5,000-level YAML instead of a stack overflow', () => {
      const deepFlow = `${'['.repeat(5000)}1${']'.repeat(5000)}`;
      const flowRes = convertConfig({ text: deepFlow }, { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 });
      expect(flowRes.ok).toBe(false);
      if (!flowRes.ok) {
        expect(flowRes.diagnostics[0]?.code).toBe('DEPTH_LIMIT');
        expect(flowRes.diagnostics[0]?.message).toContain('128-level limit');
      }

      const deepBlock = `${Array.from({ length: 1200 }, (_, i) => `${' '.repeat(i)}a:`).join('\n')}\n${' '.repeat(1200)}1`;
      const blockRes = convertConfig({ text: deepBlock }, { sourceFormat: 'yaml', targetFormat: 'json', indent: 2 });
      expect(blockRes.ok).toBe(false);
      if (!blockRes.ok) {
        expect(blockRes.diagnostics[0]?.code).toBe('DEPTH_LIMIT');
        expect(blockRes.diagnostics[0]?.message).toContain('128-level limit');
      }
    });
  });
});
