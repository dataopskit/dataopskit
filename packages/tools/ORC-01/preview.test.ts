import { describe, expect, it, vi } from 'vitest';
import { startPreview, type PreviewWorker } from './preview.ts';

/** A stand-in Worker that records what it was sent. */
function fakeWorker(postMessage: (message: unknown) => void = () => {}) {
  const sent: unknown[] = [];
  const w = {
    onmessage: null as PreviewWorker['onmessage'],
    onerror: null as PreviewWorker['onerror'],
    onmessageerror: null as PreviewWorker['onmessageerror'],
    sent,
    postMessage: vi.fn((m: unknown) => {
      sent.push(m);
      postMessage(m);
    }),
    terminate: vi.fn(),
  };
  return w satisfies PreviewWorker;
}

const handlers = () => ({ onResult: vi.fn(), onFail: vi.fn() });

describe('ORC-01 preview worker start-up (#5)', () => {
  it('sends the message and passes the answer on', () => {
    const w = fakeWorker();
    const h = handlers();
    expect(startPreview(() => w, { input: 1 }, h)).toBe(w);
    expect(w.sent).toEqual([{ input: 1 }]);
    w.onmessage!({ data: { ok: true } } as MessageEvent);
    expect(h.onResult).toHaveBeenCalledWith({ ok: true }, w);
    expect(h.onFail).not.toHaveBeenCalled();
  });

  it('fails at once, with no worker, when the worker cannot be created', () => {
    const h = handlers();
    const started = startPreview(() => {
      throw new TypeError('This document requires TrustedScriptURL assignment.');
    }, {}, h);
    expect(started).toBeNull();
    expect(h.onFail).toHaveBeenCalledExactlyOnceWith(null);
    expect(h.onResult).not.toHaveBeenCalled();
  });

  it('fails and terminates the worker when the message cannot be sent', () => {
    const w = fakeWorker(() => {
      throw new DOMException('could not be cloned', 'DataCloneError');
    });
    const h = handlers();
    expect(startPreview(() => w, {}, h)).toBeNull();
    expect(w.terminate).toHaveBeenCalledOnce();
    expect(h.onFail).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('fails when the worker script does not load or its answer cannot be read', () => {
    const w = fakeWorker();
    const h = handlers();
    startPreview(() => w, {}, h);
    w.onerror!(new Event('error') as ErrorEvent);
    w.onmessageerror!({ data: null } as MessageEvent);
    expect(h.onFail.mock.calls).toEqual([[w], [w]]);
    expect(h.onResult).not.toHaveBeenCalled();
  });
});
