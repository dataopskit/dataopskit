/**
 * The pre-import scan of a CSV or JSON file (spec.md): one request, one plain-data answer, so it
 * runs the same in process (Node, the CLI, the tests) and in the browser's scan worker
 * (scan.worker.ts, issue #89). Pure: no DOM, no engine.
 *
 * A request carries the bytes, or the picked File itself (issue #57). A File crosses to the
 * worker as a reference, so the page never holds the file's bytes: only the worker reads them,
 * and they go when the worker ends.
 */
import { scanCsv, type CsvProblem, type CsvScan, type Delimiter } from './csv.ts';
import { scanJson, type JsonProblem, type JsonScan } from './json.ts';

/** The file to scan: its bytes, or a Blob (a File) that the scan reads itself. */
export type ScanSource = { bytes: Uint8Array; file?: undefined } | { file: Blob; bytes?: undefined };

export type ScanRequest = ({ kind: 'CSV'; delimiter?: Delimiter } | { kind: 'JSON' }) & ScanSource;

export type ScanResult = { kind: 'CSV'; scan: CsvScan | CsvProblem } | { kind: 'JSON'; scan: JsonScan | JsonProblem };

/** Runs a scan, somewhere. Rejects with an error whose `code` is 'CANCELLED' when `signal` aborts. */
export type Scanner = (request: ScanRequest, signal?: AbortSignal) => Promise<ScanResult>;

/**
 * What the scan worker posts back: the result, or why the scan itself threw. `memory` is true when
 * the throw was the browser running out of room (a RangeError: an allocation failed, or the text is
 * longer than this browser's strings), not something wrong with the file.
 */
export type ScanReply = { ok: true; result: ScanResult } | { ok: false; message: string; memory?: boolean };

/** Scans bytes already in memory: the request's own, or `bytes` read from its file. */
export function scanBytes(request: ScanRequest, bytes: Uint8Array | undefined = request.bytes): ScanResult {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('The file check was given no file.');
  if (request.kind === 'CSV') {
    return { kind: 'CSV', scan: scanCsv(bytes, { delimiter: request.delimiter }) };
  }
  return { kind: 'JSON', scan: scanJson(bytes) };
}

/** The request's bytes: given, or read whole from its file. */
export async function readScanBytes(request: ScanRequest): Promise<Uint8Array> {
  if (request.bytes) return request.bytes;
  if (request.file) return new Uint8Array(await request.file.arrayBuffer());
  throw new TypeError('The file check was given no file.');
}

/** True for a failure that means the browser ran out of memory, not that the file is wrong. */
export function isMemoryFailure(failure: unknown): boolean {
  if (failure instanceof RangeError) return true;
  const message = failure instanceof Error ? failure.message : String(failure);
  return /out of memory|allocation failed|invalid string length|invalid array buffer length/i.test(message);
}

/** The scan worker's whole job, kept here so it is tested in Node. */
export async function answerScan(request: ScanRequest): Promise<ScanReply> {
  try {
    return { ok: true, result: scanBytes(request, await readScanBytes(request)) };
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : String(failure);
    return isMemoryFailure(failure) ? { ok: false, message, memory: true } : { ok: false, message };
  }
}

export function cancelled(): Error & { code: 'CANCELLED' } {
  return Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' as const });
}

/** The error a scanner rejects with when the scan ran out of memory. */
export function scanOutOfMemory(message: string): Error & { code: 'MEMORY_LIMIT' } {
  return Object.assign(new Error(message), { code: 'MEMORY_LIMIT' as const });
}

/**
 * Scans on the calling thread: the default outside the browser. A synchronous scan can't be
 * interrupted, so the signal is left to the engine step, as before the scan worker existed.
 */
export const scanInProcess: Scanner = async (request) => {
  try {
    return scanBytes(request, await readScanBytes(request));
  } catch (failure) {
    if (isMemoryFailure(failure)) throw scanOutOfMemory(failure instanceof Error ? failure.message : String(failure));
    throw failure;
  }
};
