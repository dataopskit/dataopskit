// A synthetic _delta_log (#114), built in code so it stays deterministic and small. No real table,
// user or workspace: names, ids and paths are made up. It shows a table created, filled by a
// streaming job in small files, evolved with two new columns, compacted with OPTIMIZE, upgraded to
// deletion vectors, a DELETE that writes one, and a VACUUM.
import type { LogFile } from './logic.ts';

const MIB = 1024 * 1024;
const START = Date.UTC(2026, 10, 2, 8, 0, 0);
const ENGINE = 'Apache-Spark/3.5.1 Delta-Lake/3.2.0';
const TABLE_ID = '5f1c7a2e-9b44-4c1e-8f0a-3d2b6c9e1a70';

const field = (name: string, type: unknown, nullable = true) => ({ name, type, nullable, metadata: {} });
const SCHEMA_V0 = {
  type: 'struct',
  fields: [
    field('event_id', 'long', false),
    field('event_time', 'timestamp'),
    field('user_id', 'string'),
    field('event_type', 'string'),
    field('event_date', 'date'),
  ],
};
const SCHEMA_V13 = {
  type: 'struct',
  fields: [
    ...SCHEMA_V0.fields,
    field('amount', 'decimal(12,2)'),
    field('device', { type: 'struct', fields: [field('os', 'string'), field('app_version', 'string')] }),
  ],
};

/** A small linear congruential generator, so every build gets the same sample. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

const metaData = (schema: object, configuration: Record<string, string>) => ({
  metaData: {
    id: TABLE_ID,
    name: 'events',
    format: { provider: 'parquet', options: {} },
    schemaString: JSON.stringify(schema),
    partitionColumns: ['event_date'],
    configuration,
    createdTime: START,
  },
});

const commitInfo = (version: number, operation: string, extra: Record<string, unknown> = {}) => ({
  commitInfo: {
    timestamp: START + version * 37 * 60_000,
    operation,
    operationParameters: {},
    readVersion: version === 0 ? undefined : version - 1,
    isolationLevel: 'Serializable',
    isBlindAppend: operation === 'STREAMING UPDATE' || operation === 'WRITE',
    engineInfo: ENGINE,
    ...extra,
  },
});

interface FileRef {
  path: string;
  size: number;
  records: number;
  date: string;
}

export function buildSampleLog(): LogFile[] {
  const next = random(20261102);
  const commits: unknown[][] = [];
  const live: FileRef[] = [];
  let fileNo = 0;

  const add = (
    date: string,
    size: number,
    version: number,
    { dataChange = true, records = Math.round(size / 180), deletionVector, path }: { dataChange?: boolean; records?: number; deletionVector?: object; path?: string } = {},
  ): unknown => {
    const ref: FileRef = { path: path ?? `event_date=${date}/part-${String(fileNo++).padStart(5, '0')}-c000.snappy.parquet`, size, records, date };
    live.push(ref);
    return {
      add: {
        path: ref.path,
        partitionValues: { event_date: date },
        size,
        modificationTime: START + version * 37 * 60_000,
        dataChange,
        stats: JSON.stringify({ numRecords: records, minValues: { event_id: fileNo * 1000 }, maxValues: { event_id: fileNo * 1000 + records }, nullCount: { user_id: 0 } }),
        ...(deletionVector ? { deletionVector } : {}),
      },
    };
  };
  const remove = (ref: FileRef, version: number, dataChange: boolean): unknown => {
    live.splice(live.indexOf(ref), 1);
    return {
      remove: {
        path: ref.path,
        deletionTimestamp: START + version * 37 * 60_000,
        dataChange,
        extendedFileMetadata: true,
        partitionValues: { event_date: ref.date },
        size: ref.size,
      },
    };
  };
  const day = (version: number) => `2026-11-${String(2 + Math.floor(version / 6)).padStart(2, '0')}`;
  const streaming = (version: number, files: number) => {
    const actions: unknown[] = [commitInfo(version, 'STREAMING UPDATE', { operationParameters: { outputMode: 'Append', queryId: 'a3e1c0de-0000-4000-8000-000000000001', epochId: String(version) } })];
    for (let i = 0; i < files; i++) actions.push(add(day(version), Math.round((0.6 + next() * 5.4) * MIB), version));
    commits.push(actions);
  };

  // v0: create.
  commits.push([
    commitInfo(0, 'CREATE TABLE', { operationParameters: { isManaged: 'false', partitionBy: '["event_date"]' } }),
    { protocol: { minReaderVersion: 1, minWriterVersion: 2 } },
    metaData(SCHEMA_V0, { 'delta.logRetentionDuration': 'interval 30 days' }),
  ]);
  // v1–v12: a streaming job writes a few small files per micro-batch.
  for (let v = 1; v <= 12; v++) streaming(v, 4 + Math.floor(next() * 4));
  // v13: two new columns.
  commits.push([commitInfo(13, 'ADD COLUMNS', { operationParameters: { columns: '[amount, device]' } }), metaData(SCHEMA_V13, { 'delta.logRetentionDuration': 'interval 30 days' })]);
  // v14–v17: more small files.
  for (let v = 14; v <= 17; v++) streaming(v, 5 + Math.floor(next() * 3));
  // v18: OPTIMIZE compacts the first two days into two large files; data is unchanged.
  {
    const days = ['2026-11-02', '2026-11-03'];
    const actions: unknown[] = [commitInfo(18, 'OPTIMIZE', { operationParameters: { predicate: '[]', zOrderBy: '[]' } })];
    for (const date of days) {
      const old = live.filter((f) => f.date === date);
      for (const ref of old) actions.push(remove(ref, 18, false));
      const size = old.reduce((sum, f) => sum + f.size, 0);
      const records = old.reduce((sum, f) => sum + f.records, 0);
      actions.push(add(date, size, 18, { dataChange: false, records }));
    }
    commits.push(actions);
  }
  // v19: a batch backfill writes two mid-size files.
  commits.push([commitInfo(19, 'WRITE', { operationParameters: { mode: 'Append', partitionBy: '[]' } }), add('2026-11-01', 41 * MIB, 19), add('2026-11-01', 38 * MIB, 19)]);
  // v20: deletion vectors turned on, which upgrades the protocol.
  commits.push([
    commitInfo(20, 'SET TBLPROPERTIES', { operationParameters: { properties: '{"delta.enableDeletionVectors":"true"}' } }),
    { protocol: { minReaderVersion: 3, minWriterVersion: 7, readerFeatures: ['deletionVectors'], writerFeatures: ['deletionVectors', 'appendOnly', 'invariants'] } },
    metaData(SCHEMA_V13, { 'delta.logRetentionDuration': 'interval 30 days', 'delta.enableDeletionVectors': 'true' }),
  ]);
  // v21: DELETE marks rows in one file with a deletion vector: the file is removed and re-added with it.
  {
    const target = live.find((f) => f.date === '2026-11-01')!;
    commits.push([
      commitInfo(21, 'DELETE', { operationParameters: { predicate: '["(user_id = \'test-user\')"]' } }),
      remove(target, 21, true),
      add(target.date, target.size, 21, {
        records: target.records,
        deletionVector: { storageType: 'u', pathOrInlineDv: 'ab^-aqEH.-t@S}K{vb[*k^', offset: 1, sizeInBytes: 36, cardinality: 3 },
        path: target.path,
      }),
    ]);
  }
  // v22–v23: VACUUM records only commitInfo.
  commits.push([commitInfo(22, 'VACUUM START', { operationParameters: { retentionCheckEnabled: true, defaultRetentionMillis: 604_800_000 } })]);
  commits.push([commitInfo(23, 'VACUUM END', { operationParameters: { status: 'COMPLETED' } })]);

  return commits.map((actions, version) => ({
    name: `_delta_log/${String(version).padStart(20, '0')}.json`,
    text: actions.map((a) => JSON.stringify(a)).join('\n') + '\n',
  }));
}
