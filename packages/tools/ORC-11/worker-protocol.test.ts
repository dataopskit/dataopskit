import { describe, expect, it, vi } from 'vitest';
import { ORC11_SAMPLE_INPUT } from './tool.ts';
import { answerAnalyze, startAnalyzeJob, type AnalyzeReply, type AnalyzeRequest, type WorkerLike } from './worker-protocol.ts';

const OPTIONS = { focus: '', direction: 'both', depth: 3 } as const;
const request = (id: number): AnalyzeRequest => ({ id, input: ORC11_SAMPLE_INPUT, options: { ...OPTIONS } });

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

function job(id = 1) {
  const worker = new FakeWorker();
  const onReply = vi.fn<(reply: AnalyzeReply) => void>();
  const onFail = vi.fn();
  const handle = startAnalyzeJob(() => worker, request(id), onReply, onFail);
  return { worker, onReply, onFail, handle };
}

const okReply = (id: number): AnalyzeReply => ({ id, result: { ok: false, diagnostics: [] } });

describe('ORC-11 worker messages (#3)', () => {
  it('answers a request with its id and the same result the tool gives', async () => {
    const reply = await answerAnalyze(request(7));
    expect(reply.id).toBe(7);
    expect(reply.result.ok).toBe(true);
    if (reply.result.ok) expect(reply.result.output.project.name).toBe('lakeside_analytics');
  });

  it('passes unreadable files through as diagnostics for that id', async () => {
    const reply = await answerAnalyze({ id: 2, input: { manifest: '{oops', runResults: '' }, options: OPTIONS });
    expect(reply.id).toBe(2);
    expect(reply.result).toMatchObject({ ok: false, diagnostics: [{ code: 'MALFORMED_JSON' }] });
  });

  it('validates the input as the tool does', async () => {
    const reply = await answerAnalyze({ id: 4, input: { manifest: 42, runResults: '' }, options: OPTIONS });
    expect(reply).toMatchObject({ id: 4, result: { ok: false, diagnostics: [{ code: 'INVALID_INPUT' }] } });
  });

  it.each([null, 'analyze', 42, { id: 'x', input: {}, options: {} }, { id: 1, input: null, options: {} }, { id: 1, input: {} }])(
    'never throws on a malformed message (%j)',
    async (data) => {
      const reply = await answerAnalyze(data);
      expect(reply.id).toBe(-1);
      expect(reply.result).toMatchObject({ ok: false, diagnostics: [{ code: 'ANALYZE_FAILED' }] });
    },
  );
});

describe('ORC-11 analyze job: cancel and stale replies (#3)', () => {
  it('sends the request, hands over its reply once, then stops the worker', () => {
    const { worker, onReply, onFail } = job(3);
    expect(worker.sent).toEqual([request(3)]);
    worker.reply(okReply(3));
    worker.reply(okReply(3));
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onReply).toHaveBeenCalledWith(okReply(3));
    expect(onFail).not.toHaveBeenCalled();
    expect(worker.terminated).toBe(true);
  });

  it('ignores a reply for another request', () => {
    const { worker, onReply } = job(5);
    worker.reply(okReply(4));
    worker.reply(null);
    expect(onReply).not.toHaveBeenCalled();
    expect(worker.terminated).toBe(false);
    worker.reply(okReply(5));
    expect(onReply).toHaveBeenCalledTimes(1);
  });

  it('after Cancel, terminates the worker and drops a reply already on its way', () => {
    const { worker, onReply, onFail, handle } = job(6);
    handle.cancel();
    expect(worker.terminated).toBe(true);
    worker.reply(okReply(6));
    worker.fail();
    expect(onReply).not.toHaveBeenCalled();
    expect(onFail).not.toHaveBeenCalled();
    handle.cancel();
  });

  it('a newer job does not take an older job’s reply', () => {
    const first = job(1);
    first.handle.cancel();
    const second = job(2);
    first.worker.reply(okReply(1));
    second.worker.reply(okReply(1));
    expect(first.onReply).not.toHaveBeenCalled();
    expect(second.onReply).not.toHaveBeenCalled();
    second.worker.reply(okReply(2));
    expect(second.onReply).toHaveBeenCalledWith(okReply(2));
  });

  it('reports a worker that fails to load, once, and stops it', () => {
    const { worker, onReply, onFail } = job();
    worker.fail();
    worker.fail();
    worker.reply(okReply(1));
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(onReply).not.toHaveBeenCalled();
    expect(worker.terminated).toBe(true);
  });

  it('reports a worker that cannot be created, so the page clears its busy state', () => {
    const onFail = vi.fn();
    const handle = startAnalyzeJob(
      () => {
        throw new TypeError('Blocked script URL');
      },
      request(1),
      vi.fn(),
      onFail,
    );
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(() => handle.cancel()).not.toThrow();
  });

  it('reports a request the worker cannot be sent', () => {
    const worker = new FakeWorker();
    worker.postMessage = () => {
      throw new DOMException('could not be cloned', 'DataCloneError');
    };
    const onFail = vi.fn();
    startAnalyzeJob(() => worker, request(1), vi.fn(), onFail);
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(worker.terminated).toBe(true);
  });
});
