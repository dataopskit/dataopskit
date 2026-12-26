import type { ToolDef } from './types.ts';

const MAX_HASH_BYTES = 16 * 1024;
/** The most characters that many bytes take in a link: four for every three bytes, without padding. */
const MAX_ENCODED_CHARS = Math.ceil((MAX_HASH_BYTES * 4) / 3);
const HASH_PREFIX = '#state=';
/** The link format. Raise it only for a change this reader can't open, and keep reading the older ones. */
const LINK_VERSION = 1;

/** Opening fragment for a bundled sample. Carries no input and is ignored by shared links. */
export const SAMPLE_HASH = '#sample';
export const isSampleHash = (hash: string) => hash === SAMPLE_HASH;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length % 4 === 1) {
    throw new Error('Malformed base64url state payload.');
  }
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (encoded.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export interface EncodeHashOptions {
  includeInput?: boolean;
}

export type EncodeHashResult =
  | { ok: true; hash: string; includesInput: boolean }
  | { ok: false; code: 'INPUT_SHARING_FORBIDDEN' | 'HASH_TOO_LARGE' | 'INVALID_STATE'; message: string };

/** Names the first failing field, as in "count" or "input.ports", for an INVALID_STATE message. */
function firstIssuePath(error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }> }, root: string): string {
  const path = error.issues[0]?.path ?? [];
  return [root, ...path.map(String)].join('.');
}

/**
 * Encodes tool options (and optionally input when explicitly opted-in and allowed)
 * into a URL #fragment that never reaches the server (D-012).
 *
 * The state is checked against the same schemas decodeToolHash uses, so a tool never copies a link
 * that would fail to restore (#179): a blank number field, say, is refused here with INVALID_STATE
 * instead of producing a link that opens with "Shared link options are invalid."
 */
export function encodeToolHash<In, Opt, Out>(
  tool: Pick<ToolDef<In, Opt, Out>, 'id' | 'shareInput' | 'inputSchema' | 'optionsSchema'>,
  state: { options: Opt; input?: In },
  opts?: EncodeHashOptions,
): EncodeHashResult {
  const wantsInput = opts?.includeInput === true;
  if (wantsInput && tool.shareInput === 'never') {
    return {
      ok: false,
      code: 'INPUT_SHARING_FORBIDDEN',
      message: `${tool.id} forbids including input in shared links (shareInput: "never").`,
    };
  }

  const includesInput = wantsInput && state.input !== undefined;
  const optCheck = tool.optionsSchema.safeParse(state.options);
  if (!optCheck.success) {
    return {
      ok: false,
      code: 'INVALID_STATE',
      message: `A link cannot hold these settings: ${firstIssuePath(optCheck.error, 'options')} is not valid. Fix it, then copy the link again.`,
    };
  }
  if (includesInput) {
    const inCheck = tool.inputSchema.safeParse(state.input);
    if (!inCheck.success) {
      return {
        ok: false,
        code: 'INVALID_STATE',
        message: `A link cannot hold this input: ${firstIssuePath(inCheck.error, 'input')} is not valid. Fix it, or untick the option to include your input.`,
      };
    }
  }

  const payload: Record<string, unknown> = {
    v: LINK_VERSION,
    tool: tool.id,
    options: state.options,
  };
  if (includesInput) {
    payload.input = state.input;
  }

  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  if (bytes.byteLength > MAX_HASH_BYTES) {
    return {
      ok: false,
      code: 'HASH_TOO_LARGE',
      message: `Shared link state exceeds the ${MAX_HASH_BYTES} byte limit.`,
    };
  }

  return {
    ok: true,
    hash: HASH_PREFIX + toBase64Url(bytes),
    includesInput,
  };
}

export type DecodeHashResult<In, Opt> =
  | { ok: true; options?: Opt; input?: In }
  | { ok: false; code: 'INVALID_HASH'; message: string };

/**
 * Decodes and validates a URL #state=... fragment against the tool's schemas (D-012, D-015).
 * Always ignores any input field on tools with shareInput: "never".
 */
export function decodeToolHash<In, Opt, Out>(
  tool: Pick<ToolDef<In, Opt, Out>, 'id' | 'shareInput' | 'inputSchema' | 'optionsSchema'>,
  hash: string,
): DecodeHashResult<In, Opt> {
  if (!hash || !hash.startsWith(HASH_PREFIX)) {
    return { ok: true };
  }

  // Checked before anything is decoded, so a huge link costs nothing. The decoded size is checked
  // too: it is the limit the link's writer has to keep.
  const tooLarge = { ok: false, code: 'INVALID_HASH', message: 'Shared link payload is too large.' } as const;
  if (hash.length - HASH_PREFIX.length > MAX_ENCODED_CHARS) return tooLarge;

  try {
    const raw = fromBase64Url(hash.slice(HASH_PREFIX.length));
    if (raw.byteLength > MAX_HASH_BYTES) return tooLarge;
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, code: 'INVALID_HASH', message: 'Shared link payload must be a JSON object.' };
    }
    const record = parsed as Record<string, unknown>;
    // Checked first: another version may name its fields differently. Every link the site has made has
    // a version, but a hand-made one without it has always opened, so it still does.
    if (record.v !== undefined && record.v !== LINK_VERSION) {
      return {
        ok: false,
        code: 'INVALID_HASH',
        message: 'This shared link was made for a different version of this page. Reload the page, or ask for a new link.',
      };
    }
    if (record.tool !== tool.id) {
      return { ok: false, code: 'INVALID_HASH', message: 'Shared link belongs to a different tool.' };
    }

    let options: Opt | undefined;
    if (record.options !== undefined) {
      const optCheck = tool.optionsSchema.safeParse(record.options);
      if (!optCheck.success) {
        return { ok: false, code: 'INVALID_HASH', message: 'Shared link options are invalid.' };
      }
      options = optCheck.data;
    }

    let input: In | undefined;
    if (tool.shareInput === 'opt-in' && record.input !== undefined) {
      const inCheck = tool.inputSchema.safeParse(record.input);
      if (!inCheck.success) {
        return { ok: false, code: 'INVALID_HASH', message: 'Shared link input is invalid.' };
      }
      input = inCheck.data;
    }

    return { ok: true, options, input };
  } catch {
    return { ok: false, code: 'INVALID_HASH', message: 'Could not decode shared link state.' };
  }
}

/** True for a `#state=…` shared-link fragment; false for other anchors such as `#main-content`. */
export function isSharedLinkHash(hash: string): boolean {
  return hash.startsWith(HASH_PREFIX);
}

/** The part of `window` that watchSharedLinks needs, so tests can pass a stand-in. */
export interface HashChangeTarget {
  readonly location: { readonly hash: string };
  addEventListener(type: 'hashchange', listener: () => void): void;
  removeEventListener(type: 'hashchange', listener: () => void): void;
}

/**
 * Calls `onLink(hash)` each time the page's fragment changes to a `#state=` shared link while the
 * page stays open: pasting another link for the same tool changes only the fragment, so the page
 * does not reload and a restore that runs once on mount would miss it (#172). Other fragments (the
 * skip link, guide anchors) are ignored. Like the restore on mount, `onLink` fills the form and
 * never runs the tool (D-012). Returns a function that stops watching; outside a browser it does
 * nothing.
 */
export function watchSharedLinks(
  onLink: (hash: string) => void,
  target: HashChangeTarget | undefined = (globalThis as { window?: HashChangeTarget }).window,
): () => void {
  if (!target) return () => {};
  const listener = () => {
    const hash = target.location.hash;
    if (isSharedLinkHash(hash)) onLink(hash);
  };
  target.addEventListener('hashchange', listener);
  return () => target.removeEventListener('hashchange', listener);
}
