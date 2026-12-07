import type { ToolDef } from './types.ts';

/**
 * "Send to →" hand-offs between related tools (#128). The source tool writes one small payload to
 * sessionStorage and opens the target page; the target reads it once, deletes it at once, and
 * validates it against its own schemas. Nothing goes in the URL, and nothing leaves the browser.
 *
 * Senders pass only the value the target needs (JWT Inspector sends a numeric claim, never the
 * token). A target whose shareInput is "never" accepts options only, as with shared links.
 */
export const HANDOFF_KEY = 'dok:handoff';
export const HANDOFF_TTL_MS = 60_000;
export const MAX_HANDOFF_BYTES = 16 * 1024;

/** A tool to send to: its id, and its slug for the page address. */
export type HandoffTarget = Pick<ToolDef<unknown, unknown, unknown>, 'id' | 'slug'>;

export interface HandoffPayload {
  /** Fields of the target's input; the rest come from the target's sample. */
  input?: Record<string, unknown>;
  /** Fields of the target's options; the rest come from the target's sample. */
  options?: Record<string, unknown>;
  /** A short phrase for the target's notice, such as "the exp claim". */
  what?: string;
}

interface StoredHandoff extends HandoffPayload {
  v: 1;
  from: string;
  to: string;
  at: number;
}

const noStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
  getItem: () => null,
  setItem: () => {
    throw new Error('Session storage is unavailable.');
  },
  removeItem: () => {},
};

/**
 * The page's sessionStorage, or a stand-in that holds nothing when the browser refuses it: some
 * privacy settings make even reading `window.sessionStorage` throw.
 */
export function sessionStore(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  try {
    return globalThis.sessionStorage ?? noStorage;
  } catch {
    return noStorage;
  }
}

export type SendHandoffResult =
  | { ok: true; href: string }
  | { ok: false; code: 'HANDOFF_TOO_LARGE' | 'HANDOFF_UNAVAILABLE'; message: string };

export function sendHandoff(
  storage: Pick<Storage, 'setItem'>,
  fromId: string,
  to: HandoffTarget,
  payload: HandoffPayload,
  now: number = Date.now(),
): SendHandoffResult {
  const record: StoredHandoff = { v: 1, from: fromId, to: to.id, at: now, ...payload };
  const json = JSON.stringify(record);
  if (new TextEncoder().encode(json).byteLength > MAX_HANDOFF_BYTES) {
    return { ok: false, code: 'HANDOFF_TOO_LARGE', message: `The value is larger than ${MAX_HANDOFF_BYTES} bytes.` };
  }
  try {
    storage.setItem(HANDOFF_KEY, json);
  } catch {
    return {
      ok: false,
      code: 'HANDOFF_UNAVAILABLE',
      message: 'This browser blocks session storage, so the value cannot be passed on. Copy it instead.',
    };
  }
  return { ok: true, href: `/tools/${to.slug}/` };
}

export type TakeHandoffResult<In, Opt> =
  | { ok: true; handoff: null }
  | { ok: true; handoff: { from: string; what?: string; input: In; options: Opt } }
  | { ok: false; code: 'INVALID_HANDOFF'; message: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Reads and deletes the pending hand-off. Returns `handoff: null` when there is none, when it is
 * for another tool, or when it is older than HANDOFF_TTL_MS: those are dropped without a word.
 */
export function takeHandoff<In, Opt, Out>(
  storage: Pick<Storage, 'getItem' | 'removeItem'>,
  tool: Pick<ToolDef<In, Opt, Out>, 'id' | 'shareInput' | 'inputSchema' | 'optionsSchema' | 'sample'>,
  now: number = Date.now(),
): TakeHandoffResult<In, Opt> {
  let raw: string | null;
  try {
    raw = storage.getItem(HANDOFF_KEY);
    if (raw !== null) storage.removeItem(HANDOFF_KEY);
  } catch {
    return { ok: true, handoff: null };
  }
  if (raw === null) return { ok: true, handoff: null };

  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'INVALID_HANDOFF', message: 'The value sent from another tool could not be read.' };
  }
  if (!isRecord(record) || record.v !== 1 || typeof record.to !== 'string' || typeof record.at !== 'number') {
    return { ok: false, code: 'INVALID_HANDOFF', message: 'The value sent from another tool could not be read.' };
  }
  if (record.to !== tool.id || now - record.at > HANDOFF_TTL_MS || record.at - now > 5_000) {
    return { ok: true, handoff: null };
  }
  if ((record.input !== undefined && !isRecord(record.input)) || (record.options !== undefined && !isRecord(record.options))) {
    return { ok: false, code: 'INVALID_HANDOFF', message: 'The value sent from another tool is not in the expected shape.' };
  }

  const sentInput = tool.shareInput === 'never' ? {} : (record.input ?? {});
  const input = tool.inputSchema.safeParse({ ...(tool.sample.input as object), ...sentInput });
  const options = tool.optionsSchema.safeParse({ ...(tool.sample.options as object), ...(record.options ?? {}) });
  if (!input.success || !options.success) {
    return { ok: false, code: 'INVALID_HANDOFF', message: 'The value sent from another tool does not fit this tool.' };
  }
  return {
    ok: true,
    handoff: {
      from: typeof record.from === 'string' ? record.from : '',
      ...(typeof record.what === 'string' ? { what: record.what } : {}),
      input: input.data,
      options: options.data,
    },
  };
}
