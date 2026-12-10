import { useEffect, useRef, useState } from 'react';

/**
 * Live results as you type (#6): how long the input must stay unchanged before a tool runs on its
 * own. Short enough to feel live, long enough that a tool does not run on every keystroke.
 */
export const LIVE_RUN_DELAY_MS = 200;

export interface DebouncerOptions {
  /** Milliseconds the value must stay unchanged before `run` fires. Defaults to LIVE_RUN_DELAY_MS. */
  delay?: number;
  /** Called with true when a run is scheduled and with false when it fires or is cancelled. */
  onPendingChange?: (pending: boolean) => void;
}

export interface Debouncer {
  /**
   * Reports the latest dependency values. When they differ from the last values seen and `enabled`
   * is true, `run` is scheduled after the delay; a newer change restarts the wait. The first call
   * only records the values, so the starting state never runs. When `enabled` is false the values
   * are recorded and any waiting run is cancelled, so turning live runs back on later does not run
   * the values that arrived while they were off.
   */
  update(deps: readonly unknown[], enabled?: boolean): void;
  /** Drops a waiting run, if any. Call it before a manual run so the same input does not run twice. */
  cancel(): void;
  /** True while a run is waiting for the pause to end. */
  readonly pending: boolean;
}

function sameDeps(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
}

/**
 * The framework-free half of useLiveRun: a trailing-edge debounce keyed on a list of values.
 * Pure apart from setTimeout, so it can be tested with fake timers.
 */
export function createDebouncer(run: () => void, options: DebouncerOptions = {}): Debouncer {
  const delay = options.delay ?? LIVE_RUN_DELAY_MS;
  let seen: readonly unknown[] | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function setTimer(next: ReturnType<typeof setTimeout> | undefined) {
    const wasPending = timer !== undefined;
    timer = next;
    if (wasPending !== (next !== undefined)) options.onPendingChange?.(next !== undefined);
  }

  function cancel() {
    if (timer === undefined) return;
    clearTimeout(timer);
    setTimer(undefined);
  }

  return {
    update(deps, enabled = true) {
      const first = seen === undefined;
      const changed = !first && !sameDeps(seen!, deps);
      seen = [...deps];
      if (!enabled) {
        cancel();
        return;
      }
      if (!changed) return;
      if (timer !== undefined) clearTimeout(timer);
      setTimer(
        setTimeout(() => {
          setTimer(undefined);
          run();
        }, delay),
      );
    },
    cancel,
    get pending() {
      return timer !== undefined;
    },
  };
}

export interface LiveRunOptions {
  /**
   * False pauses live runs: changes are recorded but never run. Tools turn this off after a
   * `#state=` link fills the form, so the link waits for one explicit action (D-012), and for input
   * too large to run on every pause. Defaults to true.
   */
  enabled?: boolean;
  /** Milliseconds to wait after the last change. Read once, on mount. Defaults to LIVE_RUN_DELAY_MS. */
  delay?: number;
}

export interface LiveRun {
  /** True while a change is waiting to run: show the last result as updating. */
  pending: boolean;
  /** Drops the waiting run. Call it when the user runs the tool by hand. */
  cancel(): void;
}

/**
 * Runs `run` once the values in `deps` stop changing for about 200 ms (#6). It never runs for the
 * values on mount, restarts the wait on each change, and cancels a waiting run on unmount. `run`
 * is always the latest one passed, so it reads the current form state.
 *
 * Keep the tool's primary button: it runs at once (call `cancel()` first) and stays the
 * accessible way to run.
 */
export function useLiveRun(run: () => void, deps: readonly unknown[], options: LiveRunOptions = {}): LiveRun {
  const enabled = options.enabled ?? true;
  const runRef = useRef(run);
  const [pending, setPending] = useState(false);
  const debouncerRef = useRef<Debouncer | null>(null);
  if (debouncerRef.current === null) {
    debouncerRef.current = createDebouncer(() => runRef.current(), {
      delay: options.delay,
      onPendingChange: setPending,
    });
  }
  const debouncer = debouncerRef.current;

  useEffect(() => {
    runRef.current = run;
  });

  useEffect(() => {
    debouncer.update(deps, enabled);
    // The deps list is the caller's, compared value by value inside the debouncer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, enabled]);

  useEffect(() => () => debouncer.cancel(), [debouncer]);

  return { pending, cancel: debouncer.cancel };
}
