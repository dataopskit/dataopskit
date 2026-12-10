/**
 * ORC-11 worker messages (issue #3). A manifest can be 64 MiB, and JSON.parse plus the analysis
 * would hold the main thread for seconds, so the page runs analyzeArtifacts in a worker. The
 * worker entry (worker.ts) only wires `answerAnalyze` to postMessage; the page drives it through
 * `startAnalyzeJob`. Both are DOM-free, so tests call them directly with a fake worker.
 */
import { executeTool, type ToolResult } from '@dataopskit/core';
import type { Orc11Input, Orc11Options, Orc11Output } from './logic.ts';
import { orc11Tool } from './tool.ts';

export interface AnalyzeRequest {
  /** Increases with every request; the page drops any reply that isn't for its latest one. */
  id: number;
  input: Orc11Input;
  options: Orc11Options;
}

export interface AnalyzeReply {
  id: number;
  result: ToolResult<Orc11Output>;
}

const failed = (message: string): ToolResult<Orc11Output> => ({
  ok: false,
  diagnostics: [{ level: 'error', code: 'ANALYZE_FAILED', message }],
});

function isRequest(data: unknown): data is AnalyzeRequest {
  if (data === null || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  return typeof d.id === 'number' && typeof d.input === 'object' && d.input !== null && typeof d.options === 'object' && d.options !== null;
}

/** Answers one request. Never throws: a malformed message or an unexpected error becomes a diagnostic. */
export async function answerAnalyze(data: unknown): Promise<AnalyzeReply> {
  if (!isRequest(data)) return { id: -1, result: failed('The files could not be sent to the worker. Reload and try again.') };
  try {
    return { id: data.id, result: await executeTool(orc11Tool, data.input, data.options) };
  } catch {
    return { id: data.id, result: failed('Could not analyze these files. Check that they are dbt artifacts.') };
  }
}

/** The parts of a Worker a job uses, so tests can pass a fake. */
export type WorkerLike = Pick<Worker, 'onmessage' | 'onerror' | 'onmessageerror' | 'postMessage' | 'terminate'>;

export interface AnalyzeJob {
  /** Stops the worker. No callback runs after this, even for a reply already on its way. */
  cancel(): void;
}

/**
 * Runs one request in a fresh worker and calls exactly one of `onReply` or `onFail`, unless the job
 * is cancelled first. A reply for another id is ignored, and the worker is terminated either way, so
 * a cancelled or superseded parse can never put its result on the page.
 */
export function startAnalyzeJob(
  spawn: () => WorkerLike,
  request: AnalyzeRequest,
  onReply: (reply: AnalyzeReply) => void,
  onFail: () => void,
): AnalyzeJob {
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
    const reply = event.data as AnalyzeReply | null;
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
