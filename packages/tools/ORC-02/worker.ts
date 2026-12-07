// ORC-02's worker entry: the page loads it through trustedWorker (Trusted Types, #115).
import { answerExplain } from './worker-protocol.ts';

self.onmessage = (event: MessageEvent<unknown>) => {
  self.postMessage(answerExplain(event.data));
};
