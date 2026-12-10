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
          <strong className="mono">{p.code}</strong>: {p.message}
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
 * change waits to run, or "Last valid result" while the input has errors. Visual only: the result
 * region and the field's error region already speak to screen readers.
 */
export function LiveStatus({ updating, stale }: LiveStatusProps) {
  if (!updating && !stale) return null;
  return (
    <span className="live-status" data-live={updating ? 'updating' : 'stale'} aria-hidden="true">
      {updating ? 'Updating…' : 'Last valid result'}
    </span>
  );
}
