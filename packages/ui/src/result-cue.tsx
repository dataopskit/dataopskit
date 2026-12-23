import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

/** Height of the sticky header, as in global.css's `scroll-padding-top`. */
const HEADER_PX = 72;
/** How much of a result's start must show to count as seen: its first lines, not a sliver. */
const RESULT_START_PX = 160;

export interface ResultCueState {
  /** Put this on the result panel. */
  resultRef: RefObject<HTMLElement | null>;
  /** Call this when someone starts a run by hand: the main button, Try a sample or a chosen file. */
  arm: () => void;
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

/**
 * Says a result is ready when it is off the screen (#220). On a phone, most results start below
 * the button that made them, so a run can look as if nothing happened.
 *
 * `ready` is whether a finished result is showing: not while it runs, updates or is stale. A tool
 * that takes time must stop being ready in the same event that calls `arm()`, or the last result
 * is taken for the new one.
 *
 * The cue goes away once the start of the result is on screen, or when the result is cleared or
 * changes. It never scrolls the page or moves focus by itself.
 */
export function useResultCue(ready: boolean): ResultCueState {
  const resultRef = useRef<HTMLElement>(null);
  const cueRef = useRef<HTMLDivElement>(null);
  /** The run being waited for or shown; 0 for none. */
  const [run, setRun] = useState(0);
  const [shown, setShown] = useState(false);
  const wasReady = useRef(false);

  const arm = useCallback(() => {
    wasReady.current = false;
    setRun((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!run) return;
    if (!ready) {
      // This run's result came and went, so a later result needs its own arm().
      if (wasReady.current) setRun(0);
      return;
    }
    wasReady.current = true;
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
        setRun(0);
      },
      { rootMargin: `-${HEADER_PX}px 0px -${RESULT_START_PX}px 0px` },
    );
    observer.observe(result);
    return () => {
      observer.disconnect();
      setShown(false);
    };
  }, [run, ready]);

  const view = useCallback(() => {
    const result = resultRef.current;
    if (!result) return;
    focusResult(result);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    result.scrollIntoView({ block: 'start', behavior: reduced ? 'instant' : 'smooth' });
    setRun(0);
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
