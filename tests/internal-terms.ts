/** Words from the code and our decision log that must not reach a public page. */
export const INTERNAL_TERMS: RegExp[] = [/data studio/i, /\bshareInput\b/, /pinned lockdown/i, /\b[DQ]-\d{3}\b/];
