import { executeTool } from '@dataopskit/core';
import { dat19Tool } from './tool.ts';
import type { Dat19Input, Dat19Options } from './logic.ts';

// One run per worker: the page starts a worker for each run and ends it when the result is back,
// so a new choice can stop a run in flight. The cleaned file is transferred, not copied.
self.onmessage = async (event: MessageEvent<{ input: Dat19Input; options: Dat19Options }>) => {
  const { input, options } = event.data;
  const result = await executeTool(dat19Tool, input, options);
  const transfer = result.ok && result.output.cleaned ? [result.output.cleaned.bytes.buffer as ArrayBuffer] : [];
  self.postMessage(result, { transfer });
};
