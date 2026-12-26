import { DiagnosticText } from './diagnostic.tsx';

/** One validation problem shown under a field: the code from the tool's logic.ts and its message. */
export interface FieldProblem {
  code: string;
  message: string;
}

export interface FieldErrorProps {
  /** Give the field `aria-describedby={id}` and `aria-invalid` while there are problems. */
  id: string;
  problems: readonly FieldProblem[];
}

/**
 * Validation errors under the field they belong to, for tools that run as you type (#6). The last
 * valid result stays in the result panel meanwhile.
 *
 * A polite live region, not an alert: a live run can change it at every pause while someone is
 * still typing ("10.0.0." before the last octet), and an alert would interrupt each time. The
 * region is always in the page, empty when there are no problems, so screen readers announce the
 * first error too; the field links to it with `aria-describedby` only while it has one.
 */
export function FieldError({ id, problems }: FieldErrorProps) {
  return (
    <div id={id} className="field-error" role="status" data-field="field-error">
      {problems.map((p, i) => (
        <p key={`${p.code}-${i}`}>
          <DiagnosticText code={p.code} message={p.message} />
        </p>
      ))}
    </div>
  );
}

export interface LiveStatusProps {
  /** A change is waiting to run, or running. */
  updating: boolean;
  /** The input has errors, so the result shown is from the last valid input. */
  stale: boolean;
}

/**
 * A quiet note in the result header for tools that run as you type (#6): "Updating…" while a
 * change waits to run, or "Last valid result" while the input has errors. Visual only: the field's
 * error region announces the problem, and StaleNotice says it in the result for screen readers.
 */
export function LiveStatus({ updating, stale }: LiveStatusProps) {
  if (!updating && !stale) return null;
  return (
    <span className="live-status" data-live={updating ? 'updating' : 'stale'} aria-hidden="true">
      {updating ? 'Updating…' : 'Last valid result'}
    </span>
  );
}

/** What StaleNotice says. */
export const STALE_MESSAGE = 'Current input is invalid. Showing the last valid result.';

export interface StaleNoticeProps {
  /** The input has errors, so the result shown is from the last valid input. */
  stale: boolean;
}

/**
 * A warning at the top of the result while it is kept from the last valid input (#81), in place of
 * any "valid" message. Plain text, not a live region: the field's error region already announces
 * the problem as it happens, so this one is read when someone reaches the result, without a
 * second announcement. Put it outside the result's own live region for the same reason.
 */
export function StaleNotice({ stale }: StaleNoticeProps) {
  if (!stale) return null;
  return (
    <p className="stale-notice" data-field="stale-notice">
      {STALE_MESSAGE}
    </p>
  );
}
