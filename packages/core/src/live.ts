import { useEffect, useRef, useState } from 'react';

/**
 * Live results as you type (#6): how long the input must stay unchanged before a tool runs on its
 * own. Short enough to feel live, long enough that a tool does not run on every keystroke.
 */
export const LIVE_RUN_DELAY_MS = 200;

export interface DebouncerOptions {
  /** Milliseconds the values must stay unchanged before `run` fires. Defaults to LIVE_RUN_DELAY_MS. */
  delay?: number;
  /** Called with true when a run is scheduled and with false when it fires or is cancelled. */
  onPendingChange?: (pending: boolean) => void;
}

export interface Debouncer {
  /**
   * Reports the latest values. When they differ from the last values seen, `run` is scheduled
   * after the delay, and a newer change restarts the wait. Nothing is scheduled for the first
   * values seen, while `enabled` is false, while paused, or for values just passed to `handled`.
   * Values that arrive while nothing may be scheduled are still recorded, so turning live runs
   * back on does not run them.
   */
  update(values: readonly unknown[], enabled?: boolean): void;
  /** Drops a waiting run, if any. */
  cancel(): void;
  /**
   * Stops live runs until the next `handled` call, and drops a waiting run. A `#state=` link calls
   * this before it fills the form, so the link waits for one explicit action (D-012).
   */
  pause(): void;
  /**
   * The tool just ran these values by hand (its primary button, Try a sample) or reset to them
   * (Clear): drops a waiting run, ends a pause, and does not schedule a run when `update` next
   * reports these same values.
   */
  handled(values: readonly unknown[]): void;
  /** True while a run is waiting for the pause in typing to end. */
  readonly pending: boolean;
  /** True between `pause` and the next `handled`. */
  readonly paused: boolean;
}

function sameValues(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
}

/**
 * The framework-free half of useLiveRun: a trailing-edge debounce keyed on a list of values.
 * Pure apart from setTimeout, so it can be tested with fake timers.
 */
export function createDebouncer(run: () => void, options: DebouncerOptions = {}): Debouncer {
  const delay = options.delay ?? LIVE_RUN_DELAY_MS;
  let seen: readonly unknown[] | undefined;
  let handledValues: readonly unknown[] | undefined;
  let paused = false;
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
    update(values, enabled = true) {
      const changed = seen !== undefined && !sameValues(seen, values);
      seen = [...values];
      if (handledValues) {
        const wasHandled = sameValues(handledValues, values);
        handledValues = undefined;
        if (wasHandled) {
          cancel();
          return;
        }
      }
      if (!enabled || paused) {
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
    pause() {
      paused = true;
      handledValues = undefined;
      cancel();
    },
    handled(values) {
      paused = false;
      handledValues = [...values];
      cancel();
    },
    get pending() {
      return timer !== undefined;
    },
    get paused() {
      return paused;
    },
  };
}

export interface LiveRunOptions {
  /**
   * False turns live runs off while it stays false, as DAT-02 does for input over 64 KiB: changes
   * are recorded but never run. Defaults to true.
   */
  enabled?: boolean;
  /** Milliseconds to wait after the last change. Read once, on mount. Defaults to LIVE_RUN_DELAY_MS. */
  delay?: number;
}

export interface LiveRun {
  /** True while a change is waiting to run: show the last result as updating. */
  pending: boolean;
  /** Drops the waiting run. */
  cancel(): void;
  /** Stops live runs until the next `handled` call. Call it before a `#state=` link fills the form (D-012). */
  pause(): void;
  /**
   * Call it with the values a manual run (or Clear) uses, before setting them: it drops a waiting
   * run, ends a pause, and keeps those values from running a second time.
   */
  handled(values: readonly unknown[]): void;
}

/**
 * Runs `run` once the values in `values` stop changing for about 200 ms (#6). It never runs for
 * the values on mount, restarts the wait on each change, and cancels a waiting run on unmount.
 * `run` is always the latest one passed, so it reads the current form state. Keep `values` the
 * same length on every render, like a React dependency list.
 *
 * Keep the tool's primary button: it runs at once (call `handled` first) and stays the accessible
 * way to run.
 */
export function useLiveRun(run: () => void, values: readonly unknown[], options: LiveRunOptions = {}): LiveRun {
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

  // Runs after every render: the debouncer compares the values itself, and a `handled` call must
  // be matched against the next render's values even when they did not change.
  useEffect(() => {
    debouncer.update(values, enabled);
  });

  useEffect(() => () => debouncer.cancel(), [debouncer]);

  return { pending, cancel: debouncer.cancel, pause: debouncer.pause, handled: debouncer.handled };
}
