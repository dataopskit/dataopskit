// Writes dist/_headers from worker/security-headers.js, so assets served without the Worker
// get exactly the headers the Worker sets (Q-009 design rule 7, settled in #15).
import { writeFileSync } from 'node:fs';
import { headersFileText } from '../worker/security-headers.js';

const target = new URL('../dist/_headers', import.meta.url);
writeFileSync(target, headersFileText());
console.log(`[headers] wrote ${target.pathname}`);
