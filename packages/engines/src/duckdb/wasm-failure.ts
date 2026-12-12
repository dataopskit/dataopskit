type Compile = typeof WebAssembly.instantiateStreaming;

/** Calls `report` when streaming a WASM file fails. The caller's own promise is unchanged. */
export function reportFailedCompile(wasm: { instantiateStreaming?: Compile }, report: (error: unknown) => void): void {
  const compile = wasm.instantiateStreaming;
  if (!compile) return;
  wasm.instantiateStreaming = (...args: Parameters<Compile>) => {
    const result = compile.apply(wasm, args);
    result.catch(report);
    return result;
  };
}
