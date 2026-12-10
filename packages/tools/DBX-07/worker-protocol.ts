/**
 * DBX-07 worker messages (issue #3). A log can be 64 MiB of NDJSON, and parsing every line
 * would hold the main thread for seconds, so the page runs exploreDeltaLog in a worker. The
 * worker entry (worker.ts) only wires `answerExplore` to postMessage; the page drives it through
 * `startExploreJob`. Both are DOM-free, so tests call them directly with a fake worker.
 */
import { executeTool, type ToolResult } from '@dataopskit/core';
import type { Dbx07Input, Dbx07Options, Dbx07Output } from './logic.ts';
import { dbx07Tool } from './tool.ts';

export interface ExploreRequest {
  /** Increases with every request; the page drops any reply that isn't for its latest one. */
  id: number;
  input: Dbx07Input;
  options: Dbx07Options;
}

export interface ExploreReply {
  id: number;
  result: ToolResult<Dbx07Output>;
}

const failed = (message: string): ToolResult<Dbx07Output> => ({
  ok: false,
  diagnostics: [{ level: 'error', code: 'EXPLORE_FAILED', message }],
});

function isRequest(data: unknown): data is ExploreRequest {
  if (data === null || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  return typeof d.id === 'number' && typeof d.input === 'object' && d.input !== null && typeof d.options === 'object' && d.options !== null;
}

/** Answers one request. Never throws: a malformed message or an unexpected error becomes a diagnostic. */
export async function answerExplore(data: unknown): Promise<ExploreReply> {
  if (!isRequest(data)) return { id: -1, result: failed('The files could not be sent to the worker. Reload and try again.') };
  try {
    return { id: data.id, result: await executeTool(dbx07Tool, data.input, data.options) };
  } catch {
    return { id: data.id, result: failed('Could not read these commit files. Check that they come from a _delta_log folder.') };
  }
}

/** The parts of a Worker a job uses, so tests can pass a fake. */
export type WorkerLike = Pick<Worker, 'onmessage' | 'onerror' | 'onmessageerror' | 'postMessage' | 'terminate'>;

export interface ExploreJob {
  /** Stops the worker. No callback runs after this, even for a reply already on its way. */
  cancel(): void;
}

/**
 * Runs one request in a fresh worker and calls exactly one of `onReply` or `onFail`, unless the job
 * is cancelled first. A reply for another id is ignored, and the worker is terminated either way, so
 * a cancelled or superseded parse can never put its result on the page.
 */
export function startExploreJob(
  spawn: () => WorkerLike,
  request: ExploreRequest,
  onReply: (reply: ExploreReply) => void,
  onFail: () => void,
): ExploreJob {
  let done = false;
  let worker: WorkerLike | null = null;
  const finish = () => {
    done = true;
    worker?.terminate();
    worker = null;
  };
  try {
    worker = spawn();
  } catch {
    done = true;
    onFail();
    return { cancel() {} };
  }
  worker.onmessage = (event: MessageEvent<unknown>) => {
    const reply = event.data as ExploreReply | null;
    if (done || !reply || reply.id !== request.id) return;
    finish();
    onReply(reply);
  };
  worker.onerror = worker.onmessageerror = () => {
    if (done) return;
    finish();
    onFail();
  };
  try {
    worker.postMessage(request);
  } catch {
    finish();
    onFail();
  }
  return { cancel: finish };
}
