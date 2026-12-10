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
 * valid result stays in the result panel meanwhile. Renders nothing when there are no problems.
 */
export function FieldError({ id, problems }: FieldErrorProps) {
  if (problems.length === 0) return null;
  return (
    <div id={id} className="field-error" role="alert" data-field="field-error">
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
 * region and the field's alert already speak to screen readers.
 */
export function LiveStatus({ updating, stale }: LiveStatusProps) {
  if (!updating && !stale) return null;
  return (
    <span className="live-status" data-live={updating ? 'updating' : 'stale'} aria-hidden="true">
      {updating ? 'Updating…' : 'Last valid result'}
    </span>
  );
}
