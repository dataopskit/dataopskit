import { describe, expect, it, vi } from 'vitest';
import { dbx07Tool, DBX07_DEFAULT_OPTIONS } from './tool.ts';
import { answerExplore, startExploreJob, type ExploreReply, type ExploreRequest, type WorkerLike } from './worker-protocol.ts';

const request = (id: number): ExploreRequest => ({ id, input: dbx07Tool.sample.input, options: DBX07_DEFAULT_OPTIONS });
const reply = (id: number): ExploreReply => ({ id, result: { ok: false, diagnostics: [] } });

/** A stand-in for a Worker: records what the page sends and lets the test answer or fail. */
class FakeWorker implements WorkerLike {
  onmessage: WorkerLike['onmessage'] = null;
  onerror: WorkerLike['onerror'] = null;
  onmessageerror: WorkerLike['onmessageerror'] = null;
  sent: unknown[] = [];
  terminated = false;
  postMessage(message: unknown) {
    this.sent.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  reply(data: unknown) {
    this.onmessage?.call(this as unknown as Worker, { data } as MessageEvent);
  }
  fail() {
    this.onerror?.call(this as unknown as Worker, new Event('error') as ErrorEvent);
  }
}

describe('DBX-07 worker messages (#3)', () => {
  it('answers a request with its id and the same result the tool gives', async () => {
    const r = await answerExplore(request(7));
    expect(r.id).toBe(7);
    expect(r.result.ok).toBe(true);
    if (r.result.ok) expect([r.result.output.firstVersion, r.result.output.lastVersion]).toEqual([0, 23]);
  });

  it('validates the options as the tool does', async () => {
    const r = await answerExplore({ id: 2, input: { files: [] }, options: { smallMiB: 64, mediumMiB: 16 } });
    expect(r).toMatchObject({ id: 2, result: { ok: false, diagnostics: [{ code: 'INVALID_OPTIONS' }] } });
  });

  it.each([null, 'explore', 42, { id: 'x', input: {}, options: {} }, { id: 1, input: null, options: {} }, { id: 1, input: {} }])(
    'never throws on a malformed message (%j)',
    async (data) => {
      const r = await answerExplore(data);
      expect(r.id).toBe(-1);
      expect(r.result).toMatchObject({ ok: false, diagnostics: [{ code: 'EXPLORE_FAILED' }] });
    },
  );
});

describe('DBX-07 explore job: cancel and stale replies (#3)', () => {
  function job(id: number) {
    const worker = new FakeWorker();
    const onReply = vi.fn<(r: ExploreReply) => void>();
    const onFail = vi.fn();
    const handle = startExploreJob(() => worker, request(id), onReply, onFail);
    return { worker, onReply, onFail, handle };
  }

  it('hands over the reply for its own request once, and stops the worker', () => {
    const { worker, onReply } = job(3);
    expect(worker.sent).toEqual([request(3)]);
    worker.reply(reply(2));
    expect(onReply).not.toHaveBeenCalled();
    worker.reply(reply(3));
    worker.reply(reply(3));
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(worker.terminated).toBe(true);
  });

  it('after Cancel, drops a late reply or error and has stopped the worker', () => {
    const { worker, onReply, onFail, handle } = job(4);
    handle.cancel();
    worker.reply(reply(4));
    worker.fail();
    expect(worker.terminated).toBe(true);
    expect(onReply).not.toHaveBeenCalled();
    expect(onFail).not.toHaveBeenCalled();
  });

  it('reports a worker that fails to start, so the page clears its busy state', () => {
    const { worker, onFail } = job(5);
    worker.fail();
    expect(onFail).toHaveBeenCalledTimes(1);
    const onFail2 = vi.fn();
    startExploreJob(() => {
      throw new TypeError('Blocked script URL');
    }, request(6), vi.fn(), onFail2);
    expect(onFail2).toHaveBeenCalledTimes(1);
  });
});
