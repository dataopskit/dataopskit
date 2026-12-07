// Types for index.js, so Vitest and the type check can import the Worker.
export interface AssetsBinding {
  fetch(request: Request): Promise<Response>;
}
declare const worker: {
  fetch(request: Request, env: { ASSETS: AssetsBinding }): Promise<Response>;
};
export default worker;
