/**
 * Starts the ORC-01 preview worker. Kept apart from ui.tsx so the start-up failure paths can be
 * tested without a browser: `create` is `trustedWorker(…)` on the page and a stand-in in tests.
 */

/** The parts of a Worker the preview uses. */
export interface PreviewWorker {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  onmessageerror: ((event: MessageEvent) => void) | null;
  postMessage(message: unknown): void;
  terminate(): void;
}

export interface PreviewHandlers<T, W extends PreviewWorker> {
  /** The worker's answer. */
  onResult(value: T, worker: W): void;
  /**
   * The worker could not start, failed, or sent a message that could not be read. `worker` is
   * null when it failed before it existed.
   */
  onFail(worker: W | null): void;
}

/**
 * Creates the worker, wires its handlers and sends it `message`. Returns the worker, or null when
 * it could not be created or sent the message: then `onFail` has already run, so the caller can
 * clear its busy state instead of waiting for an answer that never comes (#5).
 */
export function startPreview<T, W extends PreviewWorker>(create: () => W, message: unknown, handlers: PreviewHandlers<T, W>): W | null {
  let worker: W;
  try {
    worker = create();
  } catch {
    handlers.onFail(null);
    return null;
  }
  worker.onmessage = (event) => handlers.onResult(event.data as T, worker);
  worker.onerror = () => handlers.onFail(worker);
  worker.onmessageerror = () => handlers.onFail(worker);
  try {
    worker.postMessage(message);
  } catch {
    worker.terminate();
    handlers.onFail(null);
    return null;
  }
  return worker;
}
