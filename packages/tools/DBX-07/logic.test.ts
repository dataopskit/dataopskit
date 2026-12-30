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

  it('keeps the new version of a file when its add comes before the remove of the old one', () => {
    const dv = { storageType: 'u', pathOrInlineDv: 'xyz', offset: 4, cardinality: 1 };
    const r = run([commit(0, add('a', 100)), commit(1, add('a', 100, { deletionVector: dv }), remove('a', { size: 100 }))]);
    expect(r.output.files).toMatchObject({ activeFiles: 1, totalBytes: 100n });
  });

  it.each([{ storageType: 'i' }, { pathOrInlineDv: 'other' }, { offset: 9 }, { offset: undefined }])(
    'takes a deletion vector that differs in %j for another version of the file',
    (part) => {
      const dv = { storageType: 'u', pathOrInlineDv: 'xyz', offset: 4, cardinality: 1 };
      const r = run([commit(0, add('a', 100, { deletionVector: dv })), commit(1, remove('a', { deletionVector: { ...dv, ...part } }))]);
      expect(r.output.files.activeFiles).toBe(1);
      expect(codes(r)).toContain('UNMATCHED_REMOVE');
    },
  );

  it('counts a file added twice once, at its latest size', () => {
    const r = run([commit(0, add('a', 100)), commit(1, add('a', 250))]);
    expect(r.output.commits.map((c) => c.activeBytes)).toEqual([100n, 250n]);
    expect(r.output.files).toMatchObject({ activeFiles: 1, totalBytes: 250n });
  });

  it('leaves removed bytes unknown when an earlier remove in the commit had no size', () => {
    expect(run([commit(0, remove('a'), remove('b', { size: 5 }))]).output.commits[0]!.removedBytes).toBeNull();
  });

  it('tells a delete, a rearrangement and a protocol change apart', () => {
    const r = run([commit(0, { protocol: { minReaderVersion: 1 } }, add('a', 1)), commit(1, remove('a')), commit(2, add('b', 1, { dataChange: false }))]);
    expect(r.output.commits.map((c) => [c.rearrangeOnly, c.protocolChanged])).toEqual([[false, true], [false, false], [true, false]]);
  });

  it('reads the operation, time and engine from commitInfo, whatever action follows it', () => {
    const r = run([commit(0, info('STREAMING UPDATE', 0), { txn: { appId: 'job', version: 1 } })]);
    expect(r.output.commits[0]).toMatchObject({ operation: 'STREAMING UPDATE', time: '1970-01-01T00:00:00.000Z', engine: 'test' });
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

  it('counts operations, most frequent first, then by name', () => {
    const r = run(['MERGE', 'DELETE', 'OPTIMIZE', 'WRITE', 'WRITE'].map((operation, i) => commit(i, info(operation))));
    expect(r.output.operations).toEqual([
      { operation: 'WRITE', count: 2 },
      { operation: 'DELETE', count: 1 },
      { operation: 'MERGE', count: 1 },
      { operation: 'OPTIMIZE', count: 1 },
    ]);
  });
});

describe('history that is not complete', () => {
  it('warns when the log starts after version 0, and treats removes of earlier files as expected', () => {
    const r = run([commit(5, info('DELETE'), remove('old')), commit(6, info('WRITE'), add('n', 1))]);
    expect(r.output.complete).toBe(false);
    expect(codes(r)).toEqual(expect.arrayContaining(['PARTIAL_HISTORY', 'UNMATCHED_REMOVE', 'NO_METADATA']));
    const unmatched = (files: LogFile[]) => run(files).diagnostics.find((d) => d.code === 'UNMATCHED_REMOVE')!.message;
    expect(unmatched([commit(5, remove('old'))])).toContain('expected without the earlier history');
    expect(unmatched([commit(0, info('WRITE')), commit(2, remove('old'))])).toContain('expected without the earlier history');
    expect(unmatched([commit(0, remove('old'))])).not.toContain('expected');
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

  it.each(['1.5', '1.0000000000000001', '1.0000000000000001e0', '1e-400', '4503599627370496.5', '-1e-400'])(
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
      expect(run([{ name: name(0), text: dv }]).output.files).toMatchObject({ activeFiles: 1, totalRecords: 10n, liveRecords: null });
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

  it('sees a hidden fraction with spaces round the colon, or an exponent without a sign', () => {
    for (const size of ['"size" : 1e-400', '"size":1.0000000000000001e0']) {
      const log = { name: name(0), text: `${JSON.stringify(info('WRITE'))}\n{"add":{"path":"a",${size}}}` };
      expect(run([log]).output, size).toMatchObject({ complete: false, files: { activeFiles: 0 } });
    }
    // Only counts must be whole. A time may be rounded.
    const time = { name: name(0), text: '{"commitInfo":{"timestamp":1e-400},"add":{"path":"a","size":1.0}}' };
    expect(run([time]).output.commits[0]).toMatchObject({ time: '1970-01-01T00:00:00.000Z', addedBytes: 1n });
    // JSON.parse reads 1e999 as Infinity, which is no time at all.
    const endless = { name: name(0), text: '{"commitInfo":{"inCommitTimestamp":1e999,"timestamp":0}}' };
    expect(run([endless]).output.commits[0]!.time).toBe('1970-01-01T00:00:00.000Z');
  });

  it('skips escaped quotes in text, and counts zeros on both sides of the point', () => {
    const log = String.raw`{"add":{"path":"a\"\"size\":1e-400","size":100.0e-2}}`;
    expect(run([{ name: name(0), text: log }]).output).toMatchObject({ complete: true, files: { activeFiles: 1, totalBytes: 1n } });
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

  it.each([
    ['x00000000000000000001.json', 'NOT_A_COMMIT_FILE'],
    ['00000000000000000001.json.tmp', 'NOT_A_COMMIT_FILE'],
    // 20 digits, but too large to tell from its neighbours.
    ['99999999999999999999.json', 'NOT_A_COMMIT_FILE'],
    ['00000000000000000001.checkpoint.80a083e8-7026-4e79-81be-64bd76c43a11.json', 'CHECKPOINT_SKIPPED'],
    ['x00000000000000000001.checkpoint.parquet', 'NOT_A_COMMIT_FILE'],
    ['00000000000000000001.checkpoint.parquet.tmp', 'NOT_A_COMMIT_FILE'],
    ['00000000000000000001.crc', 'OTHER_LOG_FILES'],
    ['00000000000000000001.crc.tmp', 'NOT_A_COMMIT_FILE'],
    ['x_last_checkpoint', 'NOT_A_COMMIT_FILE'],
    ['00000000000000000001.00000000000000000003.compacted.json', 'OTHER_LOG_FILES'],
  ])('leaves out %s as %s', (file, code) => {
    const r = run([commit(0, info('WRITE')), { name: file, text: JSON.stringify(info('OTHER')) }]);
    expect(codes(r)).toEqual([code, 'NO_METADATA']);
    expect(r.output.commits.map((c) => c.operation)).toEqual(['WRITE']);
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
    expect(run(many.slice(1)).output.commitCount).toBe(MAX_FILES);
    const big = [{ name: name(0), text: 'x'.repeat(64 * MIB + 1) }];
    expect(codes(exploreDeltaLog({ files: big }, OPTS))).toEqual(['INPUT_TOO_LARGE']);
    // Exactly at the limit it is read, and has nothing in it.
    expect(codes(exploreDeltaLog({ files: [{ name: name(0), text: ' '.repeat(64 * MIB) }] }, OPTS))).toEqual(['NO_READABLE_ACTIONS']);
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
    const actions = ['txn', 'commitInfo', 'domainMetadata', 'cdc', 'checkpointMetadata', 'sidecar'];
    const r = run(actions.map((action, i) => commit(i, { [action]: {} })));
    expect(r.output).toMatchObject({ complete: true, commitCount: actions.length });
    expect(codes(r)).not.toContain('UNKNOWN_ACTION');
  });
});

describe('malformed lines', () => {
  it('skips bad lines, names where they are, and keeps the rest of the commit', () => {
    const good = commit(0, info('WRITE'), add('a', 5));
    const r = run([
      { name: good.name, text: good.text + '{"add":{"path":"b","size":\n' },
      { name: name(1), text: '[1]\n{"add":{"size":3}}\n{"remove":{}}\n"text"\n{"mystery":{}}\n{"commitInfo":"nope"}\n{"add":{"path":"","size":3}}\n' },
    ]);
    expect(r.output.files.activeFiles).toBe(1);
    const message = r.diagnostics.find((d) => d.code === 'MALFORMED_LINE')!.message;
    expect(message).toMatch(/^7 lines were not a valid action/);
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
    expect(r.diagnostics).toContainEqual(expect.objectContaining({ level: 'warning', code: 'SCHEMA_UNREADABLE', message: expect.stringContaining('version 1'), path: name(1) }));
    expect(r.output.table?.columns.map((c) => c.path)).toEqual(['id']);
  });
});

describe('schema coverage', () => {
  const before = schema(['id', 'long']);
  const after = schema(['id', 'long'], ['amount', 'int']);
  const baseline = commit(0, meta(before));

  it.each([
    ['missing', []],
    ['empty', [commit(1)]],
    ['broken metadata', [{ name: name(1), text: '{"metaData":\n' + commit(1, info('WRITE')).text }]],
    ['invalid metadata action', [commit(1, { metaData: null }, info('WRITE'))]],
    ['unreadable schema', [commit(1, meta('{'))]],
  ] as const)('compares endpoints across a gap (%s) and resumes exact attribution', (_, gap) => {
    const out = run([baseline, ...gap, commit(2, meta(after)), commit(3, meta(before))]).output;
    expect(out.schemaChanges.map((c) => c.version)).toEqual([3]);
    expect(out.schemaIntervals).toMatchObject([{ fromVersion: 0, version: 2, added: [{ path: 'amount' }] }]);
    expect(out.commits.find((c) => c.version === 2)?.schemaChanged).toBe(false);
    expect(out.commits.at(-1)?.schemaChanged).toBe(true);
    expect(out.schemaComplete).toBe(false);
    expect(out.schemaVersion).toBe(3);
  });

  it('retains matching endpoints without claiming there were no intermediate changes', () => {
    const out = run([baseline, commit(2, meta(before))]).output;
    expect(out.schemaChanges).toEqual([]);
    expect(out.schemaIntervals).toEqual([{
      fromVersion: 0, version: 2, scope: 'both', added: [], removed: [], typeChanged: [], nullabilityChanged: [], partitionColumns: null,
    }]);
  });

  it.each(['before', 'after'])('attributes readable metadata despite a broken line %s it', (order) => {
    const changed = commit(1, meta(after, ['id']));
    const broken = '{"add":';
    changed.text = order === 'before' ? broken + '\n' + changed.text : changed.text + broken;
    const result = run([baseline, changed]);
    const out = result.output;
    expect(codes(result)).toContain('MALFORMED_LINE');
    expect(out.complete).toBe(false);
    expect(out.schemaComplete).toBe(true);
    expect(out.schemaIntervals).toEqual([]);
    expect(out.schemaChanges).toMatchObject([
      { version: 1, added: [{ path: 'amount' }], partitionColumns: { from: [], to: ['id'] } },
    ]);
    expect(out.commits[1]?.schemaChanged).toBe(true);
  });

  it('still reports a missing version before readable metadata with a broken line', () => {
    const changed = commit(2, meta(after, ['id']));
    changed.text += '{"add":';
    const out = run([baseline, changed]).output;
    expect(out.schemaComplete).toBe(false);
    expect(out.schemaChanges).toEqual([]);
    expect(out.schemaIntervals).toMatchObject([
      { fromVersion: 0, version: 2, scope: 'both', added: [{ path: 'amount' }], partitionColumns: { from: [], to: ['id'] } },
    ]);
    expect(out.commits[1]?.schemaChanged).toBe(false);
  });

  it('keeps exact schema attribution when only an identified file action is invalid', () => {
    const out = run([baseline, commit(1, info('WRITE'), add('bad', -1)), commit(2, meta(after))]).output;
    expect(out.complete).toBe(false);
    expect(out.schemaComplete).toBe(true);
    expect(out.schemaChanges.map((c) => c.version)).toEqual([2]);
    expect(out.schemaIntervals).toEqual([]);
  });

  it('keeps separate baselines when partition and column gaps overlap', () => {
    const out = run([baseline, commit(1, meta('{', ['id'])), commit(3, meta(after))]).output;
    expect(out.schemaChanges.map((c) => c.version)).toEqual([1]);
    expect(out.schemaIntervals).toMatchObject([
      { scope: 'columns', fromVersion: 0, version: 3, added: [{ path: 'amount' }] },
      { scope: 'partitions', fromVersion: 1, version: 3, partitionColumns: { from: ['id'], to: [] } },
    ]);
  });

  it('keeps file coverage independent of an unreadable initial schema', () => {
    const out = run([commit(0, meta('{'), add('a', 12))]).output;
    expect(out.complete).toBe(true);
    expect(out.schemaComplete).toBe(false);
    expect(out.schemaVersion).toBeNull();
    expect(out.files.activeFiles).toBe(1);
    expect(run([baseline]).output.schemaComplete).toBe(true);
    expect(run([commit(0, info('WRITE'))]).output.schemaComplete).toBe(false);
  });

  it('tracks readable partition changes even while the column schema is missing', () => {
    const broken = commit(1, meta('{', ['id']));
    const partial = run([baseline, broken]).output;
    expect(partial.schemaChanges).toMatchObject([{ version: 1, partitionColumns: { from: [], to: ['id'] } }]);
    expect(partial.schemaVersion).toBe(0);
    expect(partial.table?.columns.map((c) => c.path)).toEqual(['id']);
    const out = run([baseline, broken, commit(2, meta(after))]).output;
    expect(out.schemaIntervals).toMatchObject([{ scope: 'columns', fromVersion: 0, version: 2, added: [{ path: 'amount' }] }]);
    expect(out.schemaChanges[1]).toMatchObject({ version: 2, added: [], partitionColumns: { from: ['id'], to: [] } });
  });

  it('does not invent empty partitions when a list is missing or malformed', () => {
    for (const partitionColumns of [undefined, null, [42]]) {
      const broken = commit(1, { metaData: { schemaString: after, partitionColumns } });
      const out = run([baseline, broken]).output;
      expect(out.table?.partitionColumns).toBeNull();
      expect(out.schemaChanges).toMatchObject([{ version: 1, added: [{ path: 'amount' }], partitionColumns: null }]);
      expect(out.schemaComplete).toBe(false);
    }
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

  it('measures how deep a schema goes, not how many columns it has', () => {
    const fields = Array.from({ length: MAX_SCHEMA_DEPTH + 1 }, (_, i) => ({ name: `c${i}`, type: { type: 'array', elementType: 'int' } }));
    expect(parseSchema(JSON.stringify({ type: 'struct', fields }))).toHaveLength(MAX_SCHEMA_DEPTH + 1);
    expect(nestsDeeperThan('[[],[],{},{}]', 2)).toBe(false);
  });

  it('skips fields it cannot name, and refuses a root that is not a struct', () => {
    const fields = [null, { type: 'int' }, { name: 'm', type: { type: 'map', fields: [{ name: 'x', type: 'int' }] } }];
    expect(parseSchema(JSON.stringify({ type: 'struct', fields }))!.map((c) => c.path)).toEqual(['m']);
    expect(parseSchema('{"type":"array","fields":[]}')).toBeNull();
    expect(parseSchema('{"type":"struct"}')).toBeNull();
    expect([typeName({ type: 'udt' }), typeName({ type: 5 })]).toEqual(['udt', 'unknown']);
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

describe('table details', () => {
  it('reads the latest protocol and metaData in full', () => {
    const protocol = { minReaderVersion: 3, minWriterVersion: 7, readerFeatures: ['r', 1], writerFeatures: ['w', null] };
    const metaData = { id: 't', name: 'n', format: { provider: 'parquet' }, schemaString: schema(), partitionColumns: ['p'], configuration: { b: '2', a: 1 }, createdTime: 0 };
    expect(run([commit(0, { protocol }, { metaData })]).output.table).toEqual({
      id: 't', name: 'n', provider: 'parquet', partitionColumns: ['p'], createdTime: '1970-01-01T00:00:00.000Z', configuration: [['a', '1'], ['b', '2']], columns: [],
      protocol: { minReaderVersion: 3, minWriterVersion: 7, readerFeatures: ['r'], writerFeatures: ['w'] },
    });
  });

  it('shows what a sparse protocol and metaData leave out as unknown or empty', () => {
    expect(run([commit(0, { protocol: {} }, { metaData: {} })]).output.table).toEqual({
      id: null, name: null, provider: null, partitionColumns: null, createdTime: null, configuration: [], columns: [],
      protocol: { minReaderVersion: null, minWriterVersion: null, readerFeatures: [], writerFeatures: [] },
    });
  });

  it('compares partition columns one by one, not by their joined text', () => {
    const lists = [['a', 'b'], ['ab'], ['a', 'b'], undefined, ['p']];
    const r = run(lists.map((partitionColumns, i) => commit(i, { metaData: { schemaString: schema(), partitionColumns } })));
    expect(r.output.schemaChanges.map((c) => c.partitionColumns)).toEqual([
      { from: ['a', 'b'], to: ['ab'] },
      { from: ['ab'], to: ['a', 'b'] },
    ]);
    expect(r.output.schemaIntervals).toMatchObject([
      { fromVersion: 2, version: 4, scope: 'partitions', partitionColumns: { from: ['a', 'b'], to: ['p'] } },
    ]);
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
    expect(totals(add('a', 1, stats(5)), add('b', 1, { stats: '{"numRecords":5' }))).toEqual([null, null]);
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
    // Not in order of size, as in a real log.
    const sizes = [70, 0.5, 2048, 3, 300, 2, 20, 200, 10].map((m) => m * MIB);
    const r = run([commit(0, ...sizes.map((s, i) => add(`f${i}`, s)))], { smallMiB: 16, mediumMiB: 64 });
    const f = r.output.files;
    expect(f).toMatchObject({ minBytes: 0.5 * MIB, medianBytes: 20 * MIB, p90Bytes: 2048 * MIB, maxBytes: 2048 * MIB });
    expect(f.under).toEqual([
      { mib: 16, count: 4, share: 4 / 9 },
      { mib: 64, count: 5, share: 5 / 9 },
    ]);
    expect(f.bins.map((b) => [b.label, b.count])).toEqual([
      ['under 1 MiB', 1], ['1–4 MiB', 2], ['4–16 MiB', 1], ['16–64 MiB', 1], ['64–128 MiB', 1], ['128–256 MiB', 1], ['256 MiB–1 GiB', 1], ['1 GiB and over', 1],
    ]);
  });

  it('puts a file exactly on a line in the upper group', () => {
    const f = run([commit(0, add('a', MIB), add('b', 16 * MIB))], { smallMiB: 1, mediumMiB: 16 }).output.files;
    expect(f.under.map((u) => u.count)).toEqual([0, 1]);
    expect(f.bins.filter((b) => b.count).map((b) => [b.label, b.count])).toEqual([['1–4 MiB', 1], ['16–64 MiB', 1]]);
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
    // Each unit from its first value on, no decimals from 100, and nothing above PiB.
    expect([1023, 1024, MIB, 99.9 * MIB, 100 * MIB, 1024 ** 4, 1024 ** 5, 1024 ** 6].map(formatBytes)).toEqual([
      '1023 B', '1.0 KiB', '1.0 MiB', '99.9 MiB', '100 MiB', '1.0 TiB', '1.0 PiB', '1024 PiB',
    ]);
  });
});

describe('notes', () => {
  /** Each note's level, code, and the numbers and one-letter file names in it, with "…" for a list cut short: what it says, without its wording. */
  const facts = (r: { diagnostics: Array<{ level: string; code: string; message: string }> }) =>
    r.diagnostics.map((d) => [d.level, d.code, ...(d.message.match(/-?\d[\d,]*\d|-?\d|\b[a-z]\.txt|…/g) ?? [])].join(' '));
  const file = (n: string): LogFile => ({ name: n, text: '{}' });
  const digits = (version: number) => name(version).slice(0, 20);

  it('counts one of each', () => {
    const r = run([
      { name: name(3), text: '{"commitInfo":{}}\n{"remove":{"path":"z"}}\n{bad\n{"new":{}}' },
      commit(3, info('X')),
      commit(5, info('W')),
      file(`${digits(0)}.checkpoint.parquet`), file('_last_checkpoint'), file('a.txt'),
    ]);
    expect(facts(r)).toEqual([
      'warning DUPLICATE_VERSION 3',
      'info CHECKPOINT_SKIPPED 1',
      'info OTHER_LOG_FILES 1',
      'warning NOT_A_COMMIT_FILE 1 20 a.txt', // a commit's name has 20 digits
      'warning PARTIAL_HISTORY 3 0 2',
      'warning VERSION_GAP 4',
      `warning INCOMPLETE_COMMITS ${digits(3)}`,
      `warning MALFORMED_LINE 1 ${digits(3)} 3`,
      'info UNKNOWN_ACTION 1',
      'info UNMATCHED_REMOVE 1',
      'info NO_TIMESTAMP 1',
      'info NO_METADATA 0', // add version 0
    ]);
  });

  it('counts all of many, and lists the first few', () => {
    const even = Array.from({ length: 11 }, (_, i) => i * 2);
    const empty = Array.from({ length: 21 }, (_, i) => 100 + i);
    const r = run([
      ...even.map((v) => ({ name: name(v), text: '{"remove":{"path":"z"}}\n{}\n{bad\n{"add":[]}\n{"add":{}}\n{"remove":{}}\n{"new":{}}' })),
      ...empty.map((v) => file(name(v))),
      file(`${digits(1)}.checkpoint.parquet`), file(`${digits(2)}.checkpoint.parquet`), file('_last_checkpoint'), file(`${digits(1)}.crc`),
      ...[...'abcdef'].map((c) => file(`${c}.txt`)),
    ]);
    expect(facts(r)).toEqual([
      'info CHECKPOINT_SKIPPED 2',
      'info OTHER_LOG_FILES 2',
      'warning NOT_A_COMMIT_FILE 6 20 a.txt b.txt c.txt d.txt e.txt …',
      'warning VERSION_GAP 1 3 5 7 9 11 13 15 …',
      ['warning INCOMPLETE_COMMITS', ...[...even, ...empty].slice(0, 20).map(digits), 12].join(' '),
      // Five bad lines in each of the 11, and one in each of the 21.
      ['warning MALFORMED_LINE 76', ...even.slice(0, 4).flatMap((v) => [2, 3, 4, 5, 6].map((line) => `${digits(v)} ${line}`)), '…'].join(' '),
      'info UNKNOWN_ACTION 11',
      'info UNMATCHED_REMOVE 11',
      'info NO_TIMESTAMP 11',
      'info NO_METADATA 0',
    ]);
  });

  it('does not say there are more when a list is just full', () => {
    const r = run([
      ...Array.from({ length: 9 }, (_, i) => commit(i * 2, info('W'))),
      ...Array.from({ length: 20 }, (_, i) => file(name(17 + i))),
      ...[...'abcde'].map((c) => file(`${c}.txt`)),
    ]);
    const lists = Object.fromEntries(facts(r).map((fact) => [fact.split(' ')[1], fact]));
    expect(lists).toMatchObject({
      NOT_A_COMMIT_FILE: 'warning NOT_A_COMMIT_FILE 5 20 a.txt b.txt c.txt d.txt e.txt',
      VERSION_GAP: 'warning VERSION_GAP 1 3 5 7 9 11 13 15',
      INCOMPLETE_COMMITS: ['warning INCOMPLETE_COMMITS', ...Array.from({ length: 20 }, (_, i) => digits(17 + i))].join(' '),
    });
    expect(lists.MALFORMED_LINE).not.toContain('…');
  });

  it('says why it cannot read a log at all', () => {
    const refused = (files: LogFile[], options = OPTS) => {
      const r = exploreDeltaLog({ files }, options);
      expect(r.ok).toBe(false);
      return facts(r);
    };
    expect(refused(Array<LogFile>(MAX_FILES + 1).fill(file('x')))).toEqual(['error TOO_MANY_FILES 2,000 2,001']);
    expect(refused([file('a.txt')])).toEqual(['warning NOT_A_COMMIT_FILE 1 20 a.txt', `error NO_COMMITS ${digits(0)}`]);
    expect(refused([{ name: name(0), text: ' '.repeat(64 * MIB + 1) }])).toEqual(['error INPUT_TOO_LARGE 64 0 64 0']); // 64.0 MiB, twice
    expect(refused([commit(0, info('W'))], { smallMiB: 0, mediumMiB: 1 })).toEqual(['error INVALID_THRESHOLDS 0']);
  });
});
