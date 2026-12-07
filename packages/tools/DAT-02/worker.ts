import { executeTool } from '@dataopskit/core';
import { dat02Tool } from './tool.ts';
import type { JsonInput, JsonOptions } from './logic.ts';
self.onmessage = async (
  event: MessageEvent<{ input: JsonInput; options: JsonOptions }>,
) => {
  const { input, options } = event.data;
  self.postMessage({
    type: 'result',
    result: await executeTool(dat02Tool, input, options),
  });
};
self.postMessage({ type: 'ready' });
