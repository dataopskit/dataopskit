import { executeTool, type ToolResult } from '@dataopskit/core';
import type { Inspection, InspectInput, InspectOptions } from './logic.ts';
import { swe08Tool } from './tool.ts';

/**
 * Two replies per run: one without a result as the work starts, so the page times the work and not
 * the wait for this script, then the result. `id` is the run's, so the page can drop a reply to a run
 * it has since replaced.
 */
export type WorkerReply = { id: number; result?: ToolResult<Inspection> };

self.onmessage = async (event: MessageEvent<{ id: number; input: InspectInput; options: InspectOptions }>) => {
  const { id, input, options } = event.data;
  self.postMessage({ id } satisfies WorkerReply);
  self.postMessage({ id, result: await executeTool(swe08Tool, input, options) } satisfies WorkerReply);
};
