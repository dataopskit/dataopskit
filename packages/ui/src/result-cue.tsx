import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

/** Height of the sticky header, as in global.css's `scroll-padding-top`. */
const HEADER_PX = 72;
/** How much of a result's start must show to count as seen: its first lines, not a sliver. */
const RESULT_START_PX = 160;

export interface ResultCueState {
  /** Put this on the result panel. */
  resultRef: RefObject<HTMLElement | null>;
  /**
   * Call this when someone starts a run by hand: the main button, Try a sample or a chosen file.
   * Pass the run's promise, or nothing if the result is set at once or `busy` covers the run.
   */
  arm: (work?: Promise<unknown>) => void;
  shown: boolean;
  cueRef: RefObject<HTMLDivElement | null>;
  view: () => void;
}

/** Moves focus to the result without scrolling. It stays out of the Tab order, as it was before. */
function focusResult(result: HTMLElement) {
  if (!result.hasAttribute('tabindex')) {
    result.tabIndex = -1;
    result.addEventListener('blur', () => result.removeAttribute('tabindex'), { once: true });
  }
  result.focus({ preventScroll: true });
}

/** One run someone asked for. `ended` is false while the promise given to `arm()` is pending. */
interface Run {
  id: number;
  ended: boolean;
}

export interface ResultCueInput {
  /** A finished result is showing that matches the input: not one that is updating or stale. */
  ready: boolean;
  /** The tool's own busy flag, for a run that isn't one promise: a worker, or a file then a query. */
  busy?: boolean;
}

/**
 * Says a result is ready when it is off the screen (#220). On a phone, most results start below
 * the button that made them, so a run can look as if nothing happened.
 *
 * Each `arm()` is good for one run. The run has ended once its promise settles and `busy` is
 * false. If a result is ready then, the cue shows while the start of that result is off the
 * screen. If not (it failed, was cleared or was replaced by an edit), the run is dropped, so a
 * later result nobody asked for, such as a live one, never picks up its cue.
 *
 * It never scrolls the page or moves focus by itself.
 */
export function useResultCue({ ready, busy = false }: ResultCueInput): ResultCueState {
  const resultRef = useRef<HTMLElement>(null);
  const cueRef = useRef<HTMLDivElement>(null);
  const lastId = useRef(0);
  /** The run being waited for or shown. */
  const [run, setRun] = useState<Run | null>(null);
  const [shown, setShown] = useState(false);

  const arm = useCallback((work?: Promise<unknown>) => {
    const id = ++lastId.current;
    setRun({ id, ended: !work });
    // finally, not then: a rejection still reaches the console, as it would without the cue.
    void work?.finally(() => setRun((current) => (current?.id === id ? { id, ended: true } : current)));
  }, []);

  useEffect(() => {
    if (!run?.ended || busy) return;
    if (!ready) {
      setRun(null);
      return;
    }
    const result = resultRef.current;
    if (!result || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[entries.length - 1]!.isIntersecting) {
          setShown(true);
          return;
        }
        // Removing a focused button would drop focus to the top of the page.
        if (cueRef.current?.contains(document.activeElement)) focusResult(result);
        setRun(null);
      },
      { rootMargin: `-${HEADER_PX}px 0px -${RESULT_START_PX}px 0px` },
    );
    observer.observe(result);
    return () => {
      observer.disconnect();
      setShown(false);
    };
  }, [run, ready, busy]);

  const view = useCallback(() => {
    const result = resultRef.current;
    if (!result) return;
    focusResult(result);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    result.scrollIntoView({ block: 'start', behavior: reduced ? 'instant' : 'smooth' });
    setRun(null);
  }, []);

  return { resultRef, arm, shown, cueRef, view };
}

/**
 * The cue itself, fixed to the bottom of the screen. Put it right after the button row, so
 * **View result** is the next Tab stop after the buttons. The live region is always in the page,
 * so screen readers announce the first cue too.
 */
export function ResultCue({ cue }: { cue: ResultCueState }) {
  return (
    <>
      <span className="visually-hidden" aria-live="polite" data-field="result-cue-status">
        {cue.shown ? 'Result ready.' : ''}
      </span>
      {cue.shown && (
        <div ref={cue.cueRef} className="result-cue" data-field="result-cue">
          <span aria-hidden="true">Result ready</span>
          <button type="button" className="btn btn-primary" onClick={cue.view}>
            View result
          </button>
        </div>
      )}
    </>
  );
}
