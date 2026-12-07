/**
 * ORC-02 worker messages (issue #146). explainSchedule can take over a second on a dense
 * schedule (`* * * * *` in America/New_York), so the page runs it in a worker. Pure: the worker
 * entry (worker.ts) only wires this to postMessage, so tests call it directly.
 */
import type { ToolResult } from '@dataopskit/core';
import { explainSchedule, type ScheduleInput, type ScheduleOptions, type ScheduleReport } from './logic.ts';

export interface ExplainRequest {
  /** Increases with every request; the page drops any reply that isn't for its latest one. */
  id: number;
  input: ScheduleInput;
  options: ScheduleOptions;
}

export interface ExplainReply {
  id: number;
  result: ToolResult<ScheduleReport>;
}

const failed = (message: string): ToolResult<ScheduleReport> => ({
  ok: false,
  diagnostics: [{ level: 'error', code: 'EXPLAIN_FAILED', message }],
});

function isRequest(data: unknown): data is ExplainRequest {
  if (data === null || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  return typeof d.id === 'number' && typeof d.input === 'object' && d.input !== null && typeof d.options === 'object' && d.options !== null;
}

/** Answers one request. Never throws: a malformed message or an unexpected error becomes a diagnostic. */
export function answerExplain(data: unknown): ExplainReply {
  if (!isRequest(data)) return { id: -1, result: failed('The schedule could not be sent to the worker. Reload and try again.') };
  try {
    return { id: data.id, result: explainSchedule(data.input, data.options) };
  } catch {
    return { id: data.id, result: failed('Could not explain this schedule. Check the fields and try fewer runs.') };
  }
}
