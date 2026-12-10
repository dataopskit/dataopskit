// DBX-07's worker entry: the page loads it through trustedWorker (Trusted Types, #115).
import { answerExplore } from './worker-protocol.ts';

self.onmessage = async (event: MessageEvent<unknown>) => {
  self.postMessage(await answerExplore(event.data));
};
