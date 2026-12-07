/**
 * Browser only: runs the pre-import scan (scan.ts) in a dedicated worker, so a large CSV or JSON
 * file doesn't block the page while it is checked (issue #89). Each scan gets its own worker,
 * terminated when it answers or when the signal aborts, so a superseded file's scan stops.
 */
import { trustedWorker } from '@dataopskit/core/trusted-types';
// Vite builds the worker and gives its hashed /_astro/ URL; new Worker goes through the
// Trusted Types policy (#115), so the literal new Worker(new URL(…)) pattern can't be used.
import scanWorkerUrl from './scan.worker.ts?worker&url';
import { cancelled, isMemoryFailure, scanInProcess, scanOutOfMemory, type ScanReply, type Scanner } from './scan.ts';

export const workerScanner: Scanner = (request, signal) => {
  if (typeof Worker === 'undefined') return scanInProcess(request, signal);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelled());
      return;
    }
    const worker = trustedWorker(scanWorkerUrl, { type: 'module', name: 'dataopskit-file-check' });
    const finish = () => {
      worker.terminate();
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      finish();
      reject(cancelled());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = (event: MessageEvent<ScanReply>) => {
      finish();
      const reply = event.data;
      if (reply.ok) resolve(reply.result);
      else reject(reply.memory ? scanOutOfMemory(reply.message) : new Error(reply.message));
    };
    worker.onmessageerror = () => {
      finish();
      reject(new Error('The file check sent an unreadable answer.'));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      finish();
      const message = event.message || 'The file check could not start.';
      reject(isMemoryFailure(new Error(message)) ? scanOutOfMemory(message) : new Error(message));
    };
    if (request.file) {
      // A File is posted as a reference to the same file, not a copy of its bytes: the worker
      // reads it, so the page never holds the whole file (issue #57).
      worker.postMessage(request);
    } else {
      // The caller keeps its bytes (a delimiter or type change scans them again), so the worker
      // gets a copy, transferred rather than cloned a second time.
      const bytes = request.bytes.slice();
      worker.postMessage({ ...request, bytes }, [bytes.buffer]);
    }
  });
};
