// Types for public/sw.js, checked by tsconfig.workers.json with the WebWorker library. That library
// types `self` as a plain WorkerGlobalScope, and a classic script like sw.js can't redeclare it, so
// this adds the ServiceWorkerGlobalScope members sw.js uses. Type-only: nothing here ships.

interface WorkerGlobalScope {
  readonly clients: Clients;
  readonly registration: ServiceWorkerRegistration;
  readonly serviceWorker: ServiceWorker;
  skipWaiting(): Promise<void>;
  addEventListener<K extends keyof ServiceWorkerGlobalScopeEventMap>(
    type: K,
    listener: (this: ServiceWorkerGlobalScope, ev: ServiceWorkerGlobalScopeEventMap[K]) => unknown,
    options?: boolean | AddEventListenerOptions,
  ): void;
}
