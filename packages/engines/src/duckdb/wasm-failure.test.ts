import { describe, expect, it, vi } from 'vitest';
import { reportFailedCompile } from './wasm-failure.ts';

type Wasm = Parameters<typeof reportFailedCompile>[0];
const flush = () => new Promise((resolve) => setTimeout(resolve));

describe('reportFailedCompile (#129)', () => {
  it('reports a failed download, and still rejects for the caller', async () => {
    const failure = new TypeError('HTTP status code is not ok');
    const wasm: Wasm = { instantiateStreaming: () => Promise.reject(failure) };
    const report = vi.fn();
    reportFailedCompile(wasm, report);
    await expect(wasm.instantiateStreaming!(new Response())).rejects.toBe(failure);
    await flush();
    expect(report.mock.calls).toEqual([[failure]]);
  });

  it('passes the arguments and the result through, and reports nothing on success', async () => {
    const compiled = { instance: {}, module: {} } as WebAssembly.WebAssemblyInstantiatedSource;
    const compile = vi.fn(() => Promise.resolve(compiled));
    const wasm: Wasm = { instantiateStreaming: compile };
    const report = vi.fn();
    reportFailedCompile(wasm, report);
    const response = new Response();
    const imports = { env: {} };
    await expect(wasm.instantiateStreaming!(response, imports)).resolves.toBe(compiled);
    await flush();
    expect(compile).toHaveBeenCalledWith(response, imports);
    expect(report).not.toHaveBeenCalled();
  });

  it('leaves a browser without streaming compilation alone', () => {
    const wasm: Wasm = {};
    reportFailedCompile(wasm, () => {});
    expect(wasm.instantiateStreaming).toBeUndefined();
  });
});
