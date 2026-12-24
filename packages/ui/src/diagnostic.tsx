export interface DiagnosticTextProps {
  /** The code from the tool's logic.ts, such as INVALID_CIDR. */
  code: string;
  message: string;
}

/**
 * What an error, a warning or a note says: the plain sentence first, then its code in small type,
 * so people can read what happened and still search for the code or quote it in a report.
 */
export function DiagnosticText({ code, message }: DiagnosticTextProps) {
  return (
    <>
      {message} <code className="diagnostic-code">{code}</code>
    </>
  );
}
