// ORC-11's worker entry: the page loads it through trustedWorker (Trusted Types, #115).
import { answer } from './worker-protocol.ts';

self.onmessage = async (event: MessageEvent<unknown>) => {
  self.postMessage(await answer(event.data));
};
