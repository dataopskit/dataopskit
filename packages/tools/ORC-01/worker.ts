import { executeTool } from '@dataopskit/core';
import { orc01Tool } from './tool.ts';
self.onmessage = async (event) => {
  try {
    self.postMessage(
      await executeTool(orc01Tool, event.data.input, event.data.options),
    );
  } catch {
    self.postMessage({
      ok: false,
      diagnostics: [
        {
          level: 'error',
          code: 'PREVIEW_ERROR',
          message:
            'Could not complete the preview. Check the fields and use a narrower expression.',
        },
      ],
    });
  }
};
