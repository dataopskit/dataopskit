/**
 * Browser only: the CSV/JSON pre-import scan off the UI thread (issue #89). A dedicated module
 * worker bundled by Vite as a same-origin, hashed /_astro/ file (CSP worker-src 'self'). One
 * request per worker; the client terminates it after the answer or on cancel. A request may
 * carry the picked File, which this worker reads itself (issue #57).
 */
import { answerScan, type ScanRequest } from './scan.ts';

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ScanRequest>) => void) | null;
  postMessage(message: unknown): void;
};

scope.onmessage = (event) => {
  void answerScan(event.data).then((reply) => scope.postMessage(reply));
};
