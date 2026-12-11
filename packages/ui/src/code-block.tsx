import type { HTMLAttributes, ReactNode } from 'react';
import { CopyButton } from './copy-button.tsx';
import { keepSelectAllInside } from './select-all.ts';

export interface CodeBlockProps extends Omit<HTMLAttributes<HTMLPreElement>, 'children' | 'onKeyDown' | 'tabIndex'> {
  /** The block's text: what's shown (unless children are given) and what Copy copies. */
  text: string;
  /** The block's accessible name, such as "Generator SQL". */
  label: string;
  /** The copy button's name. Defaults to "Copy" and the label. */
  copyLabel?: string;
  /** Marked-up content to show instead of `text`, such as highlighted SQL. It must read as `text`. */
  children?: ReactNode;
  /** -1 for a block a tool focuses itself; 0 (the default) puts it in the Tab order. */
  tabIndex?: 0 | -1;
  /**
   * Turns the copy button off while the text no longer matches the input (a live result that is
   * updating or kept from the last valid input, #81). The text stays readable and selectable.
   */
  disabled?: boolean;
  'data-field'?: string;
}

/**
 * A read-only block of code or output (#53). Clicking it focuses it, Cmd/Ctrl + A then selects only
 * its text, and the copy button copies all of it. Text renders through React (never innerHTML).
 */
export function CodeBlock({ text, label, copyLabel, children, className, tabIndex = 0, disabled = false, ...rest }: CodeBlockProps) {
  return (
    <div className="code-box">
      <pre
        {...rest}
        className={className ? `code-block ${className}` : 'code-block'}
        role="region"
        aria-label={label}
        tabIndex={tabIndex}
        onKeyDown={(event) => keepSelectAllInside(event, event.currentTarget)}
      >
        {children ?? text}
      </pre>
      <CopyButton text={text} label={copyLabel ?? `Copy ${label}`} disabled={disabled} />
    </div>
  );
}
