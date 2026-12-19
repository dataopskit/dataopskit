import { z } from 'zod';

// Disable Zod v4 JIT (new Function) before any schema is built so strict CSP
// (no 'unsafe-eval') never logs violations, even when a tool is imported standalone.
z.config({ jitless: true });

export { z };
export type * from 'zod';
