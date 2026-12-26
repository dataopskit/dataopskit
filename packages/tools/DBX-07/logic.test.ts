import { describe, expect, it } from 'vitest';
import { executeTool } from '@dataopskit/core';
import { diffSchemas, exploreDeltaLog, formatBytes, MAX_FILES, MAX_SCHEMA_DEPTH, MIB, nestsDeeperThan, parseSchema, typeName, type LogFile } from './logic.ts';
import { buildSampleLog } from './sample.ts';
import { dbx07Tool, DBX07_DEFAULT_OPTIONS } from './tool.ts';

const OPTS = DBX07_DEFAULT_OPTIONS;
const name = (version: number) => `${String(version).padStart(20, '0')}.json`;
const commit = (version: number, ...actions: object[]): LogFile => ({
  name: name(version),
  text: actions.map((a) => JSON.stringify(a)).join('\n') + '\n',
});
const schema = (...fields: Array<[string, unknown, boolean?]>) =>
  JSON.stringify({ type: 'struct', fields: fields.map(([n, type, nullable = true]) => ({ name: n, type, nullable, metadata: {} })) });
const meta = (schemaString: string, partitionColumns: string[] = []) => ({
  metaData: { id: 't1', format: { provider: 'parquet', options: {} }, schemaString, partitionColumns, configuration: {}, createdTime: 0 },
});
const info = (operation: string, timestamp = 1_700_000_000_000) => ({ commitInfo: { operation, timestamp, engineInfo: 'test' } });
const add = (path: string, size: number, extra: object = {}) => ({ add: { path, partitionValues: {}, size, modificationTime: 0, dataChange: true, ...extra } });
const remove = (path: string, extra: object = {}) => ({ remove: { path, dataChange: true, ...extra } });

function run(files: LogFile[], options = OPTS) {
  const result = exploreDeltaLog({ files }, options);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result;
}
const codes = (r: { diagnostics: Array<{ code: string }> }) => r.diagnostics.map((d) => d.code);

describe('the sample', () => {
  it('replays 24 contiguous commits with no warnings', async () => {
    const result = await executeTool(dbx07Tool, dbx07Tool.sample.input, dbx07Tool.sample.options);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics).toEqual([]);
    const out = result.output;
    expect([out.firstVersion, out.lastVersion, out.commitCount, out.complete]).toEqual([0, 23, 24, true]);
    expect(out.commits.find((c) => c.operation === 'OPTIMIZE')).toMatchObject({ rearrangeOnly: true, addedFiles: 2, removedFiles: 62 });
    expect(out.commits.find((c) => c.operation === 'DELETE')).toMatchObject({ addedFiles: 1, removedFiles: 1, rearrangeOnly: false });
    expect(out.schemaChanges).toHaveLength(1);
    expect(out.schemaChanges[0]!.added.map((c) => c.path)).toEqual(['amount', 'device', 'device.os', 'device.app_version']);
    expect(out.table?.protocol).toMatchObject({ minReaderVersion: 3, minWriterVersion: 7, readerFeatures: ['deletionVectors'] });
    expect(out.files.activeFiles).toBe(35);
    expect(out.files.under[0]!.share).toBeGreaterThan(0.8);
    expect(out.files.bins.reduce((sum, b) => sum + b.count, 0)).toBe(35);
  });

  it('keeps the record count through OPTIMIZE, and counts live rows after the DELETE', () => {
    const log = buildSampleLog();
    const at = (version: number) => run(log.slice(0, version + 1)).output.files;
    expect(at(17)).toMatchObject({ activeFiles: 93, totalRecords: 1_575_200n, liveRecords: 1_575_200n });
    expect(at(17).under[0]).toMatchObject({ mib: 16, count: 93 });
    expect(at(18)).toMatchObject({ activeFiles: 33, totalBytes: at(17).totalBytes, totalRecords: 1_575_200n, liveRecords: 1_575_200n });
    // The DELETE re-adds the same file with a deletion vector: 3 rows gone, physical records unchanged.
    expect(at(20)).toMatchObject({ totalRecords: 2_035_408n, liveRecords: 2_035_408n });
    expect(at(23)).toMatchObject({ totalRecords: 2_035_408n, liveRecords: 2_035_405n });
    expect(at(23).under[0]).toMatchObject({ mib: 16, count: 31 });
  });

  it('is the same every time it is built', () => {
    expect(buildSampleLog()).toEqual(buildSampleLog());
  });
});

describe('replay', () => {
  it('keeps the adds that were not removed, and sums sizes and records from stats', () => {
    const r = run([
      commit(0, info('CREATE TABLE'), { protocol: { minReaderVersion: 1, minWriterVersion: 2 } }, meta(schema(['id', 'long']))),
      commit(1, info('WRITE'), add('a', 10, { stats: '{"numRecords":5}' }), add('b', 20, { stats: '{"numRecords":7}' })),
      commit(2, info('DELETE'), remove('a', { size: 10 })),
    ]);
    const [, write, del] = r.output.commits;
    expect(write).toMatchObject({ addedFiles: 2, addedBytes: 30n, addedRecords: 12n, activeFiles: 2, activeBytes: 30n });
    expect(del).toMatchObject({ removedFiles: 1, removedBytes: 10n, activeFiles: 1, activeBytes: 20n });
    expect(r.output.files).toMatchObject({ activeFiles: 1, totalBytes: 20n, totalRecords: 7n, minBytes: 20, maxBytes: 20 });
  });

  it('reports unknown sizes and records rather than guessing', () => {
    const r = run([commit(0, info('WRITE'), add('a', 10), add('b', 10, { stats: '{"numRecords":3}' })), commit(1, info('DELETE'), remove('a'))]);
    expect(r.output.commits[0]!.addedRecords).toBeNull();
    expect(r.output.commits[1]!.removedBytes).toBeNull();
    expect(r.output.files.totalRecords).toBe(3n);
  });

  it('keys files by path and deletion vector, so a DV re-add replaces the original', () => {
    const dv = { storageType: 'u', pathOrInlineDv: 'xyz', offset: 4, sizeInBytes: 10, cardinality: 2 };
    const r = run([
      commit(0, info('WRITE'), add('a', 100)),
      commit(1, info('DELETE'), remove('a', { size: 100 }), add('a', 100, { deletionVector: dv })),
      commit(2, info('DELETE'), remove('a', { size: 100, deletionVector: dv }), add('a', 100, { deletionVector: { ...dv, offset: 9 } })),
    ]);
    expect(r.output.commits.map((c) => c.activeFiles)).toEqual([1, 1, 1]);
    expect(codes(r)).not.toContain('UNMATCHED_REMOVE');
  });

  it('marks a commit whose file actions all have dataChange false as a rearrangement', () => {
    const r = run([
      commit(0, info('WRITE'), add('a', 1), add('b', 1)),
      commit(1, info('OPTIMIZE'), remove('a', { dataChange: false }), remove('b', { dataChange: false }), add('c', 2, { dataChange: false })),
      commit(2, info('VACUUM START')),
    ]);
    expect(r.output.commits.map((c) => c.rearrangeOnly)).toEqual([false, true, false]);
  });

  it('takes the time from inCommitTimestamp first, then timestamp, and says when there is none', () => {
    const r = run([
      commit(0, { commitInfo: { operation: 'WRITE', timestamp: 0, inCommitTimestamp: 86_400_000 } }),
      commit(1, { commitInfo: { operation: 'WRITE', timestamp: 0 } }),
      commit(2, add('x', 1)),
    ]);
    expect(r.output.commits.map((c) => c.time)).toEqual(['1970-01-02T00:00:00.000Z', '1970-01-01T00:00:00.000Z', null]);
    expect(r.output.commits[2]!.operation).toBe('No commitInfo');
    expect(codes(r)).toContain('NO_TIMESTAMP');
  });

  it('counts operations, most frequent first', () => {
    const r = run([commit(0, info('WRITE')), commit(1, info('MERGE')), commit(2, info('WRITE'))]);
    expect(r.output.operations).toEqual([
      { operation: 'WRITE', count: 2 },
      { operation: 'MERGE', count: 1 },
    ]);
  });
});

describe('history that is not complete', () => {
  it('warns when the log starts after version 0, and treats removes of earlier files as expected', () => {
    const r = run([commit(5, info('DELETE'), remove('old')), commit(6, info('WRITE'), add('n', 1))]);
    expect(r.output.complete).toBe(false);
    expect(codes(r)).toEqual(expect.arrayContaining(['PARTIAL_HISTORY', 'UNMATCHED_REMOVE', 'NO_METADATA']));
    expect(r.diagnostics.find((d) => d.code === 'UNMATCHED_REMOVE')!.message).toContain('expected without the earlier history');
  });

  it('lists missing versions as ranges', () => {
    const r = run([commit(0, info('WRITE')), commit(2, info('WRITE')), commit(6, info('WRITE'))]);
    expect(r.output.missing).toEqual(['1', '3–5']);
    expect(codes(r)).toContain('VERSION_GAP');
  });

  it('names the whole of a large gap, and every gap', () => {
    const r = run([0, 50_000, 50_001, 9_000_000_000].map((v) => commit(v, info('WRITE'))));
    expect(r.output.missing).toEqual(['1–49999', '50002–8999999999']);
    expect(r.diagnostics.find((d) => d.code === 'VERSION_GAP')!.message).toContain('Versions 1–49999, 50002–8999999999 are missing.');
    expect(r.output).toMatchObject({ complete: false, firstVersion: 0, lastVersion: 9_000_000_000 });
  });

  it.each(['1.5', '1.0000000000000001', '1e-400', '4503599627370496.5', '-1e-400'])(
    'never rounds %s to a whole file size, row count or deletion count',
    (raw) => {
      const log = commit(0, info('WRITE'));
      log.text += `{"add":{"path":"bad","size":${raw}}}\n{"remove":{"path":"old","size":${raw}}}`;
      const bad = run([log]).output;
      expect(bad.complete).toBe(false);
      expect(bad.files.activeFiles).toBe(0);
      expect(bad.commits[0]!.removedBytes).toBeNull();

      const stats = `{"numRecords":${raw}}`;
      const counts = run([commit(0, add('a', 4, { stats }))]).output;
      expect(counts.files.totalRecords).toBeNull();
      expect(counts.commits[0]!.addedRecords).toBeNull();
      const dv = `{"add":{"path":"b","size":5,"stats":"{\\"numRecords\\":10}","deletionVector":{"cardinality":${raw}}}}`;
      expect(run([{ name: name(0), text: dv }]).output.files.liveRecords).toBeNull();
    },
  );

  it('accepts whole decimal and exponent counts and respects strings and escaped keys', () => {
    const log = String.raw`{"add":{"path":"a\"size\":1e-400","size":1.0,"stats":"{\"numRecords\":1e3}"}}
{"add":{"path":"b","\u0073ize":100e-2,"stats":"{\"numRecords\":1.2300e2}"}}
{"add":{"path":"c","size":0e-9999,"stats":"{\"numRecords\":0.00}"}}`;
    expect(run([{ name: name(0), text: log }]).output).toMatchObject({
      complete: true, files: { activeFiles: 3, totalBytes: 2n, totalRecords: 1123n },
    });
    expect(run([{ name: name(0), text: log.replace('100e-2', '1e-400') }]).output.complete).toBe(false);
  });

  it('leaves out a file whose size is impossible, and says the history is partial', () => {
    for (const size of [-1, 1.25, 2 ** 53, '5', null]) {
      const r = run([commit(0, info('WRITE'), add('a', 5)), commit(1, info('WRITE'), add('b', size as number))]);
      expect(r.output.complete, String(size)).toBe(false);
      expect(r.output.files).toMatchObject({ activeFiles: 1, totalBytes: 5n, minBytes: 5 });
      expect(r.output.commits[1]).toMatchObject({ addedFiles: 0, addedBytes: 0n });
      expect(r.diagnostics.find((d) => d.code === 'MALFORMED_LINE')!.message).toContain(`${name(1)} line 2 (add without a path or a valid size)`);
    }
    const empty = run([commit(0, info('WRITE'), add('a', 0))]);
    expect(empty.output).toMatchObject({ complete: true, files: { activeFiles: 1, totalBytes: 0n, minBytes: 0 } });
    expect(codes(empty)).not.toContain('MALFORMED_LINE');
  });

  it('counts an impossible size on a remove as not recorded', () => {
    for (const size of [-1, 1.25, 2 ** 53]) {
      const r = run([commit(0, info('WRITE'), add('a', 5)), commit(1, info('DELETE'), remove('a', { size }))]);
      expect(r.output.commits[1]).toMatchObject({ removedFiles: 1, removedBytes: null, activeFiles: 0, activeBytes: 0n });
      expect(r.output.complete).toBe(true);
    }
  });

  it('sorts files by version, whatever order they come in, and reads folder paths', () => {
    const r = run([
      { ...commit(1, info('B')), name: `_delta_log/${name(1)}` },
      { ...commit(0, info('A')), name: `table\\_delta_log\\${name(0)}` },
    ]);
    expect(r.output.commits.map((c) => c.operation)).toEqual(['A', 'B']);
  });
});

describe('files that are not plain commits', () => {
  it('leaves out checkpoints, checksums, _last_checkpoint and compacted logs, and names other files', () => {
    const r = run([
      commit(0, info('WRITE')),
      { name: '00000000000000000010.checkpoint.parquet', text: 'PAR1' },
      { name: '00000000000000000010.checkpoint.0000000001.0000000002.parquet', text: '' },
      { name: '00000000000000000000.crc', text: '{}' },
      { name: '_last_checkpoint', text: '{}' },
      { name: '00000000000000000000.00000000000000000003.compacted.json', text: '' },
      { name: 'notes.txt', text: 'x' },
      { name: '0.json', text: '{}' },
    ]);
    expect(codes(r)).toEqual(expect.arrayContaining(['CHECKPOINT_SKIPPED', 'OTHER_LOG_FILES', 'NOT_A_COMMIT_FILE']));
    expect(r.diagnostics.find((d) => d.code === 'CHECKPOINT_SKIPPED')!.message).toMatch(/^2 checkpoint files/);
    expect(r.diagnostics.find((d) => d.code === 'NOT_A_COMMIT_FILE')!.message).toContain('notes.txt, 0.json');
    expect(r.output.commitCount).toBe(1);
  });

  it('reads only the first of two files with the same version', () => {
    const r = run([commit(0, info('FIRST')), commit(0, info('SECOND'))]);
    expect(r.output.commits.map((c) => c.operation)).toEqual(['FIRST']);
    expect(codes(r)).toContain('DUPLICATE_VERSION');
  });

  it('fails when no file is a commit', () => {
    const result = exploreDeltaLog({ files: [{ name: 'x.parquet', text: '' }] }, OPTS);
    expect(result.ok).toBe(false);
    expect(codes(result)).toContain('NO_COMMITS');
  });

  it('fails past the file count and size limits', () => {
    const many = Array.from({ length: MAX_FILES + 1 }, (_, i) => commit(i, info('W')));
    expect(codes(exploreDeltaLog({ files: many }, OPTS))).toEqual(['TOO_MANY_FILES']);
    const big = [{ name: name(0), text: 'x'.repeat(64 * MIB + 1) }];
    expect(codes(exploreDeltaLog({ files: big }, OPTS))).toEqual(['INPUT_TOO_LARGE']);
  });
});

describe('readable Delta actions (#219)', () => {
  it.each(['', '  \r\n', '{bad', '{}', '{"unknown":{}}', '{"add":{"path":"a"}}', '{"remove":null}'])(
    'rejects a version with no readable actions (%j)',
    (text) => {
      const result = exploreDeltaLog({ files: [{ name: name(0), text }] }, OPTS);
      expect(result.ok).toBe(false);
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({ level: 'error', code: 'NO_READABLE_ACTIONS', message: expect.stringContaining(name(0)) }),
      );
    },
  );

  it('names skipped versions and counts only commits that contributed actions', () => {
    const r = run([commit(0), commit(1, info('WRITE'), add('a', 5)), commit(2, { futureAction: {} })]);
    expect(r.output).toMatchObject({ complete: false, firstVersion: 1, lastVersion: 1, commitCount: 1 });
    expect(r.output.commits.map((row) => row.version)).toEqual([1]);
    expect(r.output.operations).toEqual([{ operation: 'WRITE', count: 1 }]);
    expect(r.output.files.activeFiles).toBe(1);
    const warning = r.diagnostics.find((d) => d.code === 'INCOMPLETE_COMMITS')!;
    expect(warning.message).toContain(name(0));
    expect(warning.message).toContain(name(2));
    expect(warning.message).not.toContain(name(1));
  });

  it.each(['{bad', '{}', '{"add":{}}'])('keeps a readable action beside %s but marks replay partial', (line) => {
    const good = commit(0, add('a', 5));
    const r = run([{ ...good, text: good.text + line }]);
    expect(r.output.complete).toBe(false);
    expect(r.output.files.activeFiles).toBe(1);
    expect(codes(r)).toContain('INCOMPLETE_COMMITS');
  });

  it('keeps a readable commit complete when a future action is present', () => {
    const r = run([commit(0, add('a', 5), { futureAction: { x: 1 } })]);
    expect(r.output.complete).toBe(true);
    expect(r.output.files.activeFiles).toBe(1);
    expect(r.diagnostics).toContainEqual(expect.objectContaining({ code: 'UNKNOWN_ACTION', level: 'info' }));
    expect(codes(r)).not.toContain('INCOMPLETE_COMMITS');
  });

  it('counts known actions even when they do not add or remove files', () => {
    const r = run([commit(0, { txn: { appId: 'job', version: 1 } }), commit(1, info('SET TBLPROPERTIES'))]);
    expect(r.output.complete).toBe(true);
    expect(r.output.commitCount).toBe(2);
  });
});

describe('malformed lines', () => {
  it('skips bad lines, names where they are, and keeps the rest of the commit', () => {
    const good = commit(0, info('WRITE'), add('a', 5));
    const r = run([
      { name: good.name, text: good.text + '{"add":{"path":"b","size":\n' },
      { name: name(1), text: '[1]\n{"add":{"size":3}}\n{"remove":{}}\n"text"\n{"mystery":{}}\n{"commitInfo":"nope"}\n' },
    ]);
    expect(r.output.files.activeFiles).toBe(1);
    const message = r.diagnostics.find((d) => d.code === 'MALFORMED_LINE')!.message;
    expect(message).toMatch(/^6 lines were not a valid action/);
    expect(message).toContain(`${name(0)} line 3`);
    expect(message).toContain(`${name(1)} line 2 (add without a path or a valid size)`);
    expect(codes(r)).toContain('UNKNOWN_ACTION');
  });

  it('accepts CRLF line endings and blank lines', () => {
    const r = run([{ name: name(0), text: `${JSON.stringify(info('WRITE'))}\r\n\r\n${JSON.stringify(add('a', 1))}\r\n` }]);
    expect(codes(r)).toEqual(['NO_METADATA']);
    expect(r.output.files.activeFiles).toBe(1);
  });

  it('warns about an unreadable schema and keeps the last good one', () => {
    const r = run([commit(0, meta(schema(['id', 'long']))), commit(1, { metaData: { id: 't1', schemaString: '{oops', partitionColumns: [], configuration: {}, format: {} } })]);
    expect(codes(r)).toContain('SCHEMA_UNREADABLE');
    expect(r.output.table?.columns.map((c) => c.path)).toEqual(['id']);
  });
});

describe('schema', () => {
  it('names Spark types, nested and parameterised', () => {
    expect(typeName('long')).toBe('long');
    expect(typeName('decimal(10,2)')).toBe('decimal(10,2)');
    expect(typeName({ type: 'array', elementType: 'string', containsNull: true })).toBe('array<string>');
    expect(typeName({ type: 'map', keyType: 'string', valueType: { type: 'array', elementType: 'int' } })).toBe('map<string,array<int>>');
    expect(typeName({ type: 'struct', fields: [] })).toBe('struct');
    expect(typeName(42)).toBe('unknown');
  });

  it('flattens nested structs to dotted paths, but not structs inside arrays', () => {
    const cols = parseSchema(
      schema(['a', { type: 'struct', fields: [{ name: 'b', type: 'int', nullable: false, metadata: {} }] }], ['c', { type: 'array', elementType: { type: 'struct', fields: [] } }]),
    );
    expect(cols).toEqual([
      { path: 'a', type: 'struct', nullable: true },
      { path: 'a.b', type: 'int', nullable: false },
      { path: 'c', type: 'array<struct>', nullable: true },
    ]);
    expect(parseSchema('[]')).toBeNull();
    expect(parseSchema('not json')).toBeNull();
  });

  it('reads a deeply nested schemaString as unreadable instead of overflowing the stack (#5)', () => {
    // 100,000 levels of array<array<…>>, then 30,000 levels of nested structs.
    let type: unknown = 'int';
    let text = '"int"';
    for (let i = 0; i < 100_000; i += 1) text = `{"type":"array","elementType":${text},"containsNull":true}`;
    const arrays = `{"type":"struct","fields":[{"name":"deep","type":${text},"nullable":true,"metadata":{}}]}`;
    let struct = '"int"';
    for (let i = 0; i < 30_000; i += 1) struct = `{"type":"struct","fields":[{"name":"f","type":${struct},"nullable":true,"metadata":{}}]}`;
    expect(parseSchema(arrays)).toBeNull();
    expect(parseSchema(struct)).toBeNull();
    const r = run([commit(0, meta(schema(['id', 'long']))), commit(1, { metaData: { id: 't1', schemaString: struct, partitionColumns: [], configuration: {}, format: {} } })]);
    expect(codes(r)).toContain('SCHEMA_UNREADABLE');
    expect(r.output.table?.columns.map((c) => c.path)).toEqual(['id']);

    // Nested well past what real tables use is still read.
    for (let i = 0; i < 40; i += 1) type = { type: 'struct', fields: [{ name: `f${i}`, type, nullable: true, metadata: {} }] };
    const cols = parseSchema(JSON.stringify({ type: 'struct', fields: [{ name: 'top', type, nullable: true, metadata: {} }] }));
    expect(cols).toHaveLength(41);
    expect(cols!.at(-1)!.path.split('.')).toHaveLength(41);
  });

  it('counts nesting outside strings only', () => {
    expect(nestsDeeperThan('[[1]]', 2)).toBe(false);
    expect(nestsDeeperThan('[[[1]]]', 2)).toBe(true);
    expect(nestsDeeperThan('{"a":"[[[[\\"[[[["}', 1)).toBe(false);
    expect(nestsDeeperThan('[' + '"\\\\",'.repeat(3) + '[[1]]]', 2)).toBe(true);
    expect(nestsDeeperThan('{'.repeat(MAX_SCHEMA_DEPTH), MAX_SCHEMA_DEPTH)).toBe(false);
    expect(nestsDeeperThan('{'.repeat(MAX_SCHEMA_DEPTH + 1), MAX_SCHEMA_DEPTH)).toBe(true);
  });

  it('finds added, removed, retyped and nullability changes, and partition changes', () => {
    expect(
      diffSchemas(
        [
          { path: 'a', type: 'int', nullable: true },
          { path: 'b', type: 'string', nullable: true },
          { path: 'c', type: 'long', nullable: false },
        ],
        [
          { path: 'a', type: 'long', nullable: true },
          { path: 'c', type: 'long', nullable: true },
          { path: 'd', type: 'date', nullable: true },
        ],
      ),
    ).toEqual({
      added: [{ path: 'd', type: 'date', nullable: true }],
      removed: [{ path: 'b', type: 'string', nullable: true }],
      typeChanged: [{ path: 'a', from: 'int', to: 'long' }],
      nullabilityChanged: [{ path: 'c', nullable: true }],
    });
    const r = run([commit(0, meta(schema(['id', 'long']))), commit(1, meta(schema(['id', 'long']), ['id'])), commit(2, meta(schema(['id', 'long']), ['id']))]);
    expect(r.output.schemaChanges).toEqual([{ version: 1, added: [], removed: [], typeChanged: [], nullabilityChanged: [], partitionColumns: { from: [], to: ['id'] } }]);
    expect(r.output.commits.map((c) => c.schemaChanged)).toEqual([false, true, false]);
  });
});

describe('physical records and live rows', () => {
  const stats = (n: number) => ({ stats: JSON.stringify({ numRecords: n }) });
  const dv = (extra: object = {}) => ({ deletionVector: { storageType: 'u', pathOrInlineDv: 'xyz', offset: 4, sizeInBytes: 10, ...extra } });
  const totals = (...adds: object[]) => {
    const { totalRecords, liveRecords } = run([commit(0, info('WRITE'), ...adds)]).output.files;
    return [totalRecords, liveRecords];
  };

  it('are equal without deletion vectors', () => {
    expect(totals(add('a', 1, stats(5)), add('b', 1, { ...stats(7), deletionVector: null }))).toEqual([12n, 12n]);
  });

  it('differ by the cardinality of every active deletion vector', () => {
    expect(totals(add('a', 1, { ...stats(5), ...dv({ cardinality: 2 }) }), add('b', 1, { ...stats(7), ...dv({ cardinality: 7 }) }), add('c', 1, stats(1)))).toEqual([13n, 4n]);
    expect(totals(add('a', 1, { ...stats(5), ...dv({ cardinality: 0 }) }))).toEqual([5n, 5n]);
  });

  it('leave live rows out when any deletion vector has no usable cardinality', () => {
    const known = add('a', 1, { ...stats(5), ...dv({ cardinality: 2 }) });
    expect(totals(known, add('b', 1, { ...stats(7), ...dv() }))).toEqual([12n, null]);
    for (const cardinality of ['3', null, -1, 1.5, 8]) {
      expect(totals(known, add('b', 1, { ...stats(7), ...dv({ cardinality }) }))).toEqual([12n, null]);
    }
    expect(totals(known, add('b', 1, { ...stats(7), deletionVector: 'xyz' }))).toEqual([12n, null]);
  });

  it('stay exact past 2^53, and after removals', () => {
    const big = Number.MAX_SAFE_INTEGER;
    const files = [add('a', big, stats(big)), add('b', 2, { ...stats(2), ...dv({ cardinality: 1 }) })];
    const r = run([commit(0, info('WRITE'), ...files), commit(1, info('DELETE'), remove('a', { size: big }))]);
    expect(r.output.commits[0]).toMatchObject({ addedBytes: 9007199254740993n, addedRecords: 9007199254740993n, activeBytes: 9007199254740993n });
    expect(r.output.commits[1]).toMatchObject({ removedBytes: 9007199254740991n, activeBytes: 2n });
    expect(r.output.files).toMatchObject({ totalBytes: 2n, totalRecords: 2n, liveRecords: 1n });
    expect(totals(...files)).toEqual([9007199254740993n, 9007199254740992n]);
  });

  it('are both left out when any active file has no numRecords', () => {
    expect(totals(add('a', 1, stats(5)), add('b', 1, dv({ cardinality: 2 })))).toEqual([null, null]);
  });

  it('treat a numRecords that is not a whole number from 0 up as missing', () => {
    for (const numRecords of [-1, 2.5, '5', null, 2 ** 53]) {
      const bad = add('b', 1, { stats: JSON.stringify({ numRecords }) });
      expect(totals(add('a', 1, stats(5)), bad)).toEqual([null, null]);
      expect(run([commit(0, info('WRITE'), bad)]).output.commits[0]!.addedRecords).toBeNull();
    }
    expect(totals(add('a', 1, stats(0)))).toEqual([0n, 0n]);
  });

  it('count only active files: a replaced deletion vector no longer matters', () => {
    const first = dv();
    const r = run([
      commit(0, info('WRITE'), add('a', 1, stats(5))),
      commit(1, info('DELETE'), remove('a'), add('a', 1, { ...stats(5), ...first })),
      commit(2, info('DELETE'), remove('a', first), add('a', 1, { ...stats(5), ...dv({ offset: 9, cardinality: 4 }) })),
    ]);
    expect(r.output.files).toMatchObject({ activeFiles: 1, totalRecords: 5n, liveRecords: 1n });
  });
});

describe('file health', () => {
  it('computes percentiles, shares under both lines and size bins', () => {
    const sizes = [0.5, 2, 3, 10, 20, 70, 200, 300, 2048].map((m) => Math.round(m * MIB));
    const r = run([commit(0, ...sizes.map((s, i) => add(`f${i}`, s)))], { smallMiB: 16, mediumMiB: 64 });
    const f = r.output.files;
    expect(f.medianBytes).toBe(20 * MIB);
    expect(f.p90Bytes).toBe(2048 * MIB);
    expect(f.under).toEqual([
      { mib: 16, count: 4, share: 4 / 9 },
      { mib: 64, count: 5, share: 5 / 9 },
    ]);
    expect(f.bins.map((b) => b.count)).toEqual([1, 2, 1, 1, 1, 1, 1, 1]);
  });

  it('handles a table with no active files', () => {
    const r = run([commit(0, info('CREATE TABLE'))]);
    expect(r.output.files).toMatchObject({ activeFiles: 0, totalBytes: 0n, minBytes: null, medianBytes: null, totalRecords: null });
    expect(r.output.files.under[0]!.share).toBe(0);
  });

  it('refuses thresholds in the wrong order', async () => {
    expect(codes(exploreDeltaLog({ files: [commit(0, info('W'))] }, { smallMiB: 64, mediumMiB: 64 }))).toEqual(['INVALID_THRESHOLDS']);
    const viaTool = await executeTool(dbx07Tool, { files: [commit(0, info('W'))] }, { smallMiB: 64, mediumMiB: 16 });
    expect(viaTool.ok).toBe(false);
  });

  it('formats sizes in binary units', () => {
    expect([formatBytes(512), formatBytes(1536), formatBytes(5 * MIB), formatBytes(300 * MIB), formatBytes(3 * 1024 * MIB), formatBytes(1536n)]).toEqual([
      '512 B',
      '1.5 KiB',
      '5.0 MiB',
      '300 MiB',
      '3.0 GiB',
      '1.5 KiB',
    ]);
  });
});
