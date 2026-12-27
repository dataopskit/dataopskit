export interface DiagnosticTextProps {
  /** The code from the tool's logic.ts, such as INVALID_CIDR. */
  code: string;
  message: string;
  /** How serious it is. Pass it for anything that can sit on a good result. */
  level?: 'error' | 'warning' | 'info';
}

/**
 * What an error, a warning or a note says. An error is the plain sentence, then its code in small
 * type, so people can search for the code or quote it in a report. A warning or a note on a good
 * result is the sentence alone: its code is only the `data-note` attribute, for tests.
 */
export function DiagnosticText({ code, message, level = 'error' }: DiagnosticTextProps) {
  if (level !== 'error') return <span data-note={code}>{message}</span>;
  return (
    <>
      {message} <code className="diagnostic-code">{code}</code>
    </>
  );
}
