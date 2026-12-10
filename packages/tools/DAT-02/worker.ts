import { executeTool } from '@dataopskit/core';
import { dat02Tool } from './tool.ts';
import type { JsonInput, JsonOptions } from './logic.ts';
// `id` comes back with the result, so the page can drop the reply to a run it has since replaced
// (live results as you type, #6).
self.onmessage = async (
  event: MessageEvent<{ id: number; input: JsonInput; options: JsonOptions }>,
) => {
  const { id, input, options } = event.data;
  self.postMessage({
    type: 'result',
    id,
    result: await executeTool(dat02Tool, input, options),
  });
};
self.postMessage({ type: 'ready' });
