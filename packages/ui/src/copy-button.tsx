import { useEffect, useRef, useState } from 'react';
import { copyText, COPY_MESSAGES, type CopyOutcome } from './copy.ts';

/** How long "Copied" stays on screen. A failure stays until the next click. */
export const COPIED_MS = 2000;

export interface CopyButtonProps {
  /** The text to copy, or a function that returns it at click time (for an editor's current text). */
  text: string | (() => string);
  /** The button's accessible name and tooltip, such as "Copy SQL". */
  label: string;
  className?: string;
  /**
   * Turns the button off, for text that no longer matches the input: a live result that is
   * updating or kept from the last valid input (#81).
   */
  disabled?: boolean;
}

/** Two overlapping squares, the usual copy icon. Decorative: the button carries the name. */
export function CopyIcon() {
  return (
    <svg className="copy-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <rect x="5.5" y="5.5" width="8.5" height="8.5" rx="1.5" />
      <path d="M10.5 3.5V3a1.5 1.5 0 0 0-1.5-1.5H3A1.5 1.5 0 0 0 1.5 3v6A1.5 1.5 0 0 0 3 10.5h.5" />
    </svg>
  );
}

/**
 * An icon button that copies text (#53). The result shows beside it and is announced politely:
 * "Copied" for two seconds, or how to copy by hand when the clipboard can't be used.
 */
export function CopyButton({ text, label, className, disabled = false }: CopyButtonProps) {
  const [outcome, setOutcome] = useState<CopyOutcome | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A click after unmount, or a newer click, never lets an older result write over the newer one.
  const latest = useRef(0);

  useEffect(() => () => {
    latest.current += 1;
    if (timer.current) clearTimeout(timer.current);
  }, []);

  async function copy() {
    const click = ++latest.current;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setOutcome(null);
    const result = await copyText(typeof text === 'function' ? text() : text);
    if (click !== latest.current) return;
    setOutcome(result);
    if (result === 'copied') timer.current = setTimeout(() => setOutcome(null), COPIED_MS);
  }

  return (
    <span className={className ? `copy-control ${className}` : 'copy-control'}>
      <span className="copy-status" role="status" aria-live="polite">
        {outcome ? COPY_MESSAGES[outcome] : ''}
      </span>
      <button
        type="button"
        className="copy-button"
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={() => void copy()}
      >
        <CopyIcon />
      </button>
    </span>
  );
}
