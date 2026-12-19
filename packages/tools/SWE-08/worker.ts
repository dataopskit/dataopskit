import { executeTool } from '@dataopskit/core';
import type { InspectInput, InspectOptions } from './logic.ts';
import { swe08Tool } from './tool.ts';

// `id` comes back with the result, so the page can drop the reply to a run it has since replaced.
self.onmessage = async (event: MessageEvent<{ id: number; input: InspectInput; options: InspectOptions }>) => {
  const { id, input, options } = event.data;
  self.postMessage({ id, result: await executeTool(swe08Tool, input, options) });
};
