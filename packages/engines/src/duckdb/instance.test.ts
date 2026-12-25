import { Field, Int32, Schema, tableFromArrays, type RecordBatch } from 'apache-arrow';
import { describe, expect, it, vi } from 'vitest';
import { runStreamedQuery, type StreamableConnection, type StreamableReader } from './instance.ts';

function intBatch(values: number[]): RecordBatch {
  return tableFromArrays({ n: new Int32Array(values) }).batches[0]!;
}

function fakeConn(reader: StreamableReader, cancelImpl: () => Promise<unknown> = async () => true) {
  const cancelSent = vi.fn(cancelImpl);
  const conn: StreamableConnection = {
    send: vi.fn(async () => reader),
    query: vi.fn(async () => ({ toArray: () => [] })),
    cancelSent,
  };
  return { conn, cancelSent };
}

describe('runStreamedQuery stream cleanup', () => {
  it('calls cancelSent when reading a batch throws mid-stream, and preserves the original error', async () => {
    const first = intBatch([1, 2]);
    const reader: StreamableReader = {
      schema: first.schema,
      open: async () => undefined,
      async *[Symbol.asyncIterator]() {
        yield first;
        throw new Error('Conversion Error: division by zero');
      },
    };
    const { conn, cancelSent } = fakeConn(reader, async () => {
      throw new Error('secondary cancel error');
    });

    await expect(runStreamedQuery(conn, 'SELECT 1/x', 100)).rejects.toMatchObject({
      code: 'QUERY_FAILED',
      message: 'Conversion Error: division by zero',
    });
    expect(cancelSent).toHaveBeenCalledTimes(1);
  });

  it('calls cancelSent when reader.open() throws', async () => {
    const schema = new Schema([new Field('n', new Int32(), true)]);
    const reader: StreamableReader = {
      schema,
      open: async () => {
        throw new Error('Runtime Error: failed to open stream');
      },
      async *[Symbol.asyncIterator]() {},
    };
    const { conn, cancelSent } = fakeConn(reader);

    await expect(runStreamedQuery(conn, 'SELECT 1', 100)).rejects.toMatchObject({
      code: 'QUERY_FAILED',
      message: 'Runtime Error: failed to open stream',
    });
    expect(cancelSent).toHaveBeenCalledTimes(1);
  });

  it('calls cancelSent when maxRows truncates the stream, and skips it when drained', async () => {
    const batch = intBatch([1, 2, 3]);
    const makeReader = (): StreamableReader => ({
      schema: batch.schema,
      open: async () => undefined,
      async *[Symbol.asyncIterator]() {
        yield batch;
      },
    });

    const truncated = fakeConn(makeReader());
    const res1 = await runStreamedQuery(truncated.conn, 'SELECT n', 2);
    expect(res1).toMatchObject({ rows: [{ n: 1 }, { n: 2 }], rowCount: 2, truncated: true });
    expect(truncated.cancelSent).toHaveBeenCalledTimes(1);

    const drained = fakeConn(makeReader());
    const res2 = await runStreamedQuery(drained.conn, 'SELECT n', 10);
    expect(res2).toMatchObject({ rows: [{ n: 1 }, { n: 2 }, { n: 3 }], rowCount: 3, truncated: false });
    expect(drained.cancelSent).not.toHaveBeenCalled();
  });
});
