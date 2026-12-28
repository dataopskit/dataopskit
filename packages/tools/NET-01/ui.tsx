import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ProportionStrip } from '@dataopskit/charts';
import {
  decodeToolHash,
  watchSharedLinks,
  encodeToolHash,
  executeTool,
  sendHandoff,
  sessionStore,
  takeHandoff,
  type Diagnostic,
  type ToolResult,
} from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { useShareConsent } from '@dataopskit/core/share-consent';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { net01Tool } from './tool.ts';
import { bitmaskView, type BitmaskView, type CidrOutput } from './logic.ts';
import type { AddressType } from './ranges.ts';
import { CodeBlock, DiagnosticText, FieldError, LabelRow, LiveStatus, StaleNotice } from '@dataopskit/ui';

/** The subnet planner takes the network as its block to split (#128). */
const SUBNET_PLANNER = { id: 'NET-03', slug: 'cidr-overlap-subnet-planner' };

/** The info diagnostic shown beside the Network value rather than in the list above (#26). */
const NORMALIZED = 'HOST_BITS_NORMALIZED';

/**
 * The 32 address bits, network bits filled (#139). One tab stop: arrow keys, Home and End move
 * between bits, and Enter, Space or a click ends the prefix at that bit.
 */
function BitStrip({ view, onPick }: { view: BitmaskView; onPick: (prefix: number) => void }) {
  const headingId = useId();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const [focus, setFocus] = useState(Math.max(0, view.prefix - 1));
  useEffect(() => setFocus(Math.max(0, view.prefix - 1)), [view.prefix]);

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>, i: number) {
    const next =
      e.key === 'ArrowRight' || e.key === 'ArrowDown'
        ? Math.min(31, i + 1)
        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
          ? Math.max(0, i - 1)
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? 31
              : null;
    if (next === null) return;
    e.preventDefault();
    setFocus(next);
    refs.current[next]?.focus();
  }

  return (
    <div className="net01-bitmask" data-field="bitmask">
      <h3 className="net01-heading" id={headingId}>
        Address bits
      </h3>
      <p className="field-hint">
        The first {view.prefix} {view.prefix === 1 ? 'bit is' : 'bits are'} the network. Select a bit to end the prefix there.
      </p>
      <div className="net01-bits" role="group" aria-labelledby={headingId}>
        {view.octets.map((o) => (
          <div key={o.index} className="net01-octet">
            <div className="net01-octet-bits">
              {o.bits.map((b) => (
                <button
                  key={b.index}
                  ref={(el) => {
                    refs.current[b.index] = el;
                  }}
                  type="button"
                  className={`net01-bit mono${b.network ? ' is-network' : ''}${b.index === view.prefix - 1 ? ' is-edge' : ''}`}
                  tabIndex={b.index === focus ? 0 : -1}
                  aria-label={`Bit ${b.index + 1}: ${b.value}, ${b.network ? 'network' : 'host'}. Set prefix to /${b.index + 1}`}
                  aria-current={b.index + 1 === view.prefix ? 'true' : undefined}
                  data-bit={b.index + 1}
                  onFocus={() => setFocus(b.index)}
                  onKeyDown={(e) => onKeyDown(e, b.index)}
                  onClick={() => onPick(b.index + 1)}
                >
                  {b.value}
                </button>
              ))}
            </div>
            <span className="net01-octet-value mono" aria-hidden="true">
              {o.value}
            </span>
          </div>
        ))}
      </div>
      <ProportionStrip
        title={`How the /${view.prefix} block divides`}
        desc={view.parts.map((p) => `${p.label}: ${p.count.toLocaleString('en-US')} (${p.first} to ${p.last})`).join('. ')}
        className="net01-parts"
        height={14}
        segments={view.parts.map((p) => ({ key: p.kind, label: p.label, value: p.count }))}
      />
    </div>
  );
}

const count = (n: number) => n.toLocaleString('en-US');
/** "Private-Use (RFC 1918)", but "Documentation (TEST-NET-1), RFC 5737" rather than two pairs of brackets. */
const withRfcs = (name: string, rfc: number[]) => {
  if (!rfc.length) return name;
  const list = rfc.map((r) => `RFC ${r}`).join(', ');
  return name.endsWith(')') ? `${name}, ${list}` : `${name} (${list})`;
};

/**
 * Whether the block is public, private-use or another special-purpose range (#161), as the first
 * details row. Private-use and CGNAT space aren't routed on the public internet (RFC 1918 §3,
 * RFC 6598), so an internet-facing allow list never sees them.
 */
function AddressTypeRow({ type, network }: { type: AddressType; network: string }) {
  const unrouted = type.category === 'private' || type.category === 'shared';
  return (
    <div className="net01-address-type">
      <dt>Address type</dt>
      <dd data-field="addressType">{type.kind === 'special' ? withRfcs(type.name, type.rfc) : type.name}</dd>
      <dd className="net01-type-note" data-field="addressTypeNote">
        {type.kind === 'public' &&
          'Outside every special-purpose and multicast range: public unicast space. That is not proof the block is allocated or routed.'}
        {type.kind === 'special' && type.matchedCidr !== network && (
          <>
            Inside <span className="mono">{type.matchedCidr}</span>.{' '}
          </>
        )}
        {type.category === 'shared' && 'Shared address space for carrier-grade NAT, not RFC 1918 private use. '}
        {unrouted &&
          'Not routed on the public internet. Internet-facing services, such as a Snowflake account reached over the internet, see your network’s public address instead; a private range only matches traffic that arrives over private connectivity, such as AWS PrivateLink.'}
        {type.kind === 'special' && !unrouted && (
          <>
            Not ordinary public address space. The{' '}
            <a href="/tools/ipv4-address-classifier/">IPv4 Address Classifier</a> explains an address in it.
          </>
        )}
        {type.kind === 'mixed' &&
          (type.publicAddresses
            ? `${count(type.publicAddresses)} public addresses; the rest are in these special-purpose ranges:`
            : 'No public addresses; the block covers these special-purpose ranges:')}
        {type.kind === 'special' && type.contains.length > 0 && ' It includes these more specific ranges:'}
        {type.contains.length > 0 && (
          <ul className="net01-type-list" data-field="addressTypeRanges">
            {type.contains.map((c) => (
              <li key={c.cidr}>
                <span className="mono">{c.cidr}</span> {c.name}
              </li>
            ))}
          </ul>
        )}
      </dd>
    </div>
  );
}

/** A good result: the three headline values first, then masks, the bit strip and the raw JSON (#26). */
export function CidrResultView({
  output: out,
  diagnostics,
  onSplit,
  onPick,
  locked = false,
}: {
  output: CidrOutput;
  diagnostics: Diagnostic[];
  onSplit: () => void;
  onPick: (prefix: number) => void;
  /** The result no longer matches the input (updating or stale): its copy and send are off (#81). */
  locked?: boolean;
}) {
  // The normalization note sits with the Network value it explains (#26); any other
  // diagnostic keeps the list above the result.
  const normalized = diagnostics.find((d) => d.code === NORMALIZED);
  const others = diagnostics.filter((d) => d.code !== NORMALIZED);
  const view = bitmaskView(out.inputAddress, out.prefixLength);
  return (
    <div className="result-content">
      {others.length > 0 && (
        <div className="diagnostic-list">
          {others.map((d, idx) => (
            <div key={`${d.code}-${idx}`} className={`diagnostic diagnostic-${d.level}`}>
              <DiagnosticText code={d.code} message={d.message} level={d.level} />
            </div>
          ))}
        </div>
      )}

      {/* The three answers people come for lead the result (#26). */}
      <dl className="kpi-grid net01-headline" data-field="headline">
        <div className="kpi-card kpi-card-primary net01-network">
          <dt className="kpi-label">Network</dt>
          <dd className="kpi-value mono" data-field="network">{out.network}</dd>
          {normalized && (
            <dd className="kpi-sub net01-normalized" data-field="normalized">
              Normalized from <span className="mono">{`${out.inputAddress}/${out.prefixLength}`}</span>: host
              bits cleared to the network boundary.
            </dd>
          )}
          <dd className="kv-action">
            <button type="button" className="btn btn-subtle" disabled={locked} onClick={onSplit}>
              Split in Subnet Planner <span aria-hidden="true">→</span>
            </button>
          </dd>
        </div>
        <div className="kpi-card">
          <dt className="kpi-label">Usable hosts</dt>
          <dd className="kpi-value mono" data-field="usableHosts">{out.usableHosts.toLocaleString('en-US')}</dd>
          {/* Labelled so it reads apart from the full block range, which includes network and broadcast (#35). */}
          <dd className="kpi-sub">
            Usable range{' '}
            <span className="mono" data-field="usableRange">{out.usableRange}</span>
          </dd>
        </div>
        <div className="kpi-card net01-range">
          <dt className="kpi-label">Full block range</dt>
          <dd className="kpi-value mono" data-field="addressRange">
            <span data-field="firstAddress">{out.firstAddress}</span>
            {' – '}
            <span data-field="lastAddress">{out.lastAddress}</span>
          </dd>
          <dd className="kpi-sub">
            <span className="mono" data-field="totalAddresses">{out.totalAddresses.toLocaleString('en-US')}</span>{' '}
            {out.totalAddresses === 1 ? 'address' : 'addresses'}
          </dd>
        </div>
      </dl>

      <dl className="kv-list" data-field="details">
        <AddressTypeRow type={out.addressType} network={out.network} />
        <div>
          <dt>Netmask</dt>
          <dd className="mono" data-field="netmask">{out.netmask}</dd>
        </div>
        <div>
          <dt>Wildcard mask</dt>
          <dd className="mono" data-field="wildcardMask">{out.wildcardMask}</dd>
        </div>
        <div>
          <dt>Broadcast</dt>
          <dd className="mono" data-field="broadcast">{out.broadcastNote}</dd>
        </div>
        {out.binaryNetmask && (
          <div>
            <dt>Binary netmask</dt>
            <dd className="mono" data-field="binaryNetmask">{out.binaryNetmask}</dd>
          </div>
        )}
      </dl>

      {view && <BitStrip view={view} onPick={onPick} />}

      <p className="result-note">{out.note}</p>

      <details className="raw-json">
        <summary>Raw JSON output</summary>
        <CodeBlock className="mono" label="Raw JSON output" copyLabel="Copy raw JSON" disabled={locked} text={JSON.stringify(out, null, 2)} />
      </details>
    </div>
  );
}

export function Net01ToolUi() {
  const inputId = useId();
  const binaryId = useId();
  const shareInputId = useId();
  const errorId = useId();

  const [cidr, setCidr] = useState<string>(net01Tool.sample.input.cidr);
  const [includeBinary, setIncludeBinary] = useState<boolean>(
    net01Tool.sample.options.includeBinary ?? false,
  );
  const consent = useShareConsent();
  const [result, setResult] = useState<ToolResult<CidrOutput> | null>(null);
  const [resultStatus, setResultStatus] = useState<string>('');
  const [copyMessage, setCopyMessage] = useState<string>('');
  /** What opening a #state= link did: filled the form (info), or could not be read (error). */
  const [linkNotice, setLinkNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  /** Errors from a live run, shown under the field while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const runId = useRef(0);

  // Live results (#6): run once typing pauses. A blank field clears the result.
  const live = useLiveRun(() => {
    if (!cidr.trim()) {
      runId.current++;
      setFieldErrors([]);
      setResult(null);
      setResultStatus('');
    } else void runCalculation(cidr, includeBinary, 'live');
  }, [cidr, includeBinary]);

  /**
   * A manual run (the button, Try a sample, a bit, the checkbox) replaces the result, errors
   * included. A live run that fails keeps the last valid result and shows the errors under the field.
   */
  async function runCalculation(nextCidr: string, nextBinary: boolean, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') {
      live.handled([nextCidr, nextBinary]);
      // Only here: a live run must not wipe "Link copied" when the copy comes right after an edit.
      setCopyMessage('');
    }
    const id = ++runId.current;
    setLinkNotice(null);
    const res = await executeTool(
      net01Tool,
      { cidr: nextCidr },
      { includeBinary: nextBinary },
    );
    if (id !== runId.current) return;
    if (mode === 'live' && !res.ok) {
      setFieldErrors(res.diagnostics);
      setResult((current) => (current?.ok ? current : null));
      return;
    }
    setFieldErrors([]);
    setResult(res);
    if (res.ok) {
      setResultStatus(
        `Calculated ${res.output.network}: ${res.output.usableHosts.toLocaleString('en-US')} usable ${res.output.usableHosts === 1 ? 'host' : 'hosts'}.`,
      );
    } else {
      setResultStatus('');
    }
  }

  /** Fills the form from a #state= link and returns true, or returns false when there is none. Never runs. */
  function restoreLink(hash: string): boolean {
    const decoded = decodeToolHash(net01Tool, hash);
    if (!decoded.ok || decoded.input || decoded.options) {
      // Fill the form without a live run: the link waits for one explicit run (D-012, #6).
      live.pause();
      runId.current++;
      setFieldErrors([]);
    }
    if (!decoded.ok) {
      setLinkNotice({ kind: 'error', text: `${decoded.message} Nothing was run. Enter a CIDR block or click Try a sample.` });
      return true;
    }
    if (decoded.input || decoded.options) {
      setIncludeBinary((current) => decoded.options?.includeBinary ?? current);
      if (decoded.input) {
        setCidr(decoded.input.cidr);
        consent.reset();
      }
      setLinkNotice({ kind: 'info', text: 'Loaded from a shared link. Select Calculate to run it.' });
      return true;
    }
    return false;
  }

  useEffect(() => {
    // A shared #state= link fills the form but never runs on its own (D-012, #146), and a link
    // that can't be read says so instead of quietly showing the sample. So does a value pasted on
    // the home page (#7), which is read once and deleted; the link wins over it.
    const handoff = takeHandoff(sessionStore(), net01Tool);
    if (restoreLink(window.location.hash)) {
      // The link's state is in the form.
    } else if (!handoff.ok) {
      setLinkNotice({ kind: 'info', text: `${handoff.message} Nothing was run. Enter a CIDR block or click Try a sample. (${handoff.code})` });
    } else if (handoff.handoff) {
      // Fill the form without a live run: a hand-off waits for one explicit run, as a link does (#6).
      live.pause();
      setCidr(handoff.handoff.input.cidr);
      setIncludeBinary(handoff.handoff.options.includeBinary ?? false);
      setLinkNotice({ kind: 'info', text: `Filled in with ${handoff.handoff.what ?? 'a value from another tool'}. Select Calculate to run it.` });
    } else {
      void runCalculation(net01Tool.sample.input.cidr, false);
    }
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    return watchSharedLinks((hash) => {
      setResult(null);
      setResultStatus('');
      setCopyMessage('');
      restoreLink(hash);
    });
    // Run once on mount: restore the link's state, or show the sample's output.
  }, []);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    void runCalculation(cidr, includeBinary);
  }

  function handleTrySample() {
    const sampleCidr = net01Tool.sample.input.cidr;
    const sampleBinary = net01Tool.sample.options.includeBinary ?? false;
    replaceFieldText(inputId, sampleCidr);
    setCidr(sampleCidr);
    consent.reset();
    setIncludeBinary(sampleBinary);
    void runCalculation(sampleCidr, sampleBinary);
  }

  function handleClear() {
    replaceFieldText(inputId, '');
    live.handled(['', includeBinary]);
    runId.current++;
    setFieldErrors([]);
    setCidr('');
    consent.reset();
    setResult(null);
    setResultStatus('');
    setCopyMessage('');
    setLinkNotice(null);
  }

  async function handleCopyJson() {
    if (!result || !result.ok) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(result.output, null, 2));
      setCopyMessage('Copied JSON result to clipboard.');
    } catch {
      setCopyMessage('Clipboard unavailable. Select and copy the JSON output manually.');
    }
  }

  async function handleCopyLink() {
    const encoded = encodeToolHash(
      net01Tool,
      {
        options: { includeBinary },
        input: consent.included ? { cidr } : undefined,
      },
      { includeInput: consent.included },
    );
    if (!encoded.ok) {
      setCopyMessage(encoded.message);
      return;
    }
    const shareUrl = `${window.location.origin}${window.location.pathname}${encoded.hash}`;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopyMessage(
        encoded.includesInput
          ? 'Copied link (includes your CIDR input in #hash — never sent to a server).'
          : 'Copied link (options only — your input is excluded).',
      );
    } catch {
      setCopyMessage('Clipboard unavailable. Share URL: ' + shareUrl);
    }
  }

  /** A bit in the strip was chosen: keep the address as typed, end the prefix at that bit. */
  function pickPrefix(output: CidrOutput, prefix: number) {
    const next = `${output.inputAddress}/${prefix}`;
    setCidr(next);
    void runCalculation(next, includeBinary);
  }

  function sendNetwork(output: CidrOutput) {
    const block = output.network; // Already in CIDR form, such as 10.42.5.0/24.
    const sent = sendHandoff(sessionStore(), net01Tool.id, SUBNET_PLANNER, {
      // Split into four by default: two more prefix bits, capped at /32.
      input: { block, list: '', hosts: '' },
      options: { mode: 'split', splitBy: 'prefix', prefix: Math.min(output.prefixLength + 2, 32) },
      what: `${block} from ${net01Tool.name}`,
    });
    if (sent.ok) location.assign(sent.href);
    else setCopyMessage(sent.message);
  }

  // A kept result is marked while a change waits to run or the input has errors, and nothing in it
  // can be copied or sent on until it matches the input again (#81).
  const stale = fieldErrors.length > 0 && !!result?.ok;
  const locked = live.pending || stale;

  return (
    <div className="tool-workbench net01-tool" data-tool-id="NET-01">
      <form className="tool-panel" onSubmit={handleSubmit} noValidate>
        <div className="field-group">
          <LabelRow sample={cidr === net01Tool.sample.input.cidr}>
            <label className="field-label" htmlFor={inputId}>
              IPv4 address / prefix
            </label>
          </LabelRow>
          <input
            id={inputId}
            ref={consent.field}
            name="cidr"
            type="text"
            className="text-input mono"
            value={cidr}
            onChange={(e) => {
              setCidr(e.target.value);
              setCopyMessage('');
            }}
            aria-invalid={fieldErrors.length > 0 || undefined}
            aria-describedby={fieldErrors.length > 0 ? errorId : undefined}
            placeholder="10.42.5.17/24"
            spellCheck={false}
            autoComplete="off"
            inputMode="url"
          />
          <p className="field-hint">
            Enter IPv4/prefix from /0 to /32. Host bits are normalized to the network boundary.
          </p>
          <FieldError id={errorId} problems={fieldErrors} />
        </div>

        <label className="checkbox-row" htmlFor={binaryId}>
          <input
            id={binaryId}
            type="checkbox"
            checked={includeBinary}
            onChange={(e) => {
              const next = e.target.checked;
              setIncludeBinary(next);
              setCopyMessage('');
              if (cidr.trim()) {
                void runCalculation(cidr, next);
              }
            }}
          />
          <span>Show 32-bit binary netmask</span>
        </label>

        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Calculate
          </button>
          <button type="button" className="btn" onClick={handleTrySample}>
            Try a sample
          </button>
          <button type="button" className="btn" onClick={handleClear}>
            Clear
          </button>
        </div>

        <div className="share-box">
          <div className="share-row">
            <button type="button" className="btn btn-subtle net01-quiet" onClick={handleCopyLink}>
              Copy share link
            </button>
            <label className="checkbox-row checkbox-small" htmlFor={shareInputId}>
              <input
                id={shareInputId}
                type="checkbox"
                checked={consent.included}
                onChange={(e) => consent.set(e.target.checked)}
              />
              <span>Include my input in link</span>
            </label>
          </div>
          {consent.included ? (
            <p className="share-warning">
              Warning: anyone with the link will see your input. Links can also appear in browser history and chat logs.
            </p>
          ) : (
            <p className="field-hint">
              Shared links store options in the URL #hash and exclude your input by default.
            </p>
          )}
        </div>
      </form>

      <section
        className="tool-panel result-panel"
        aria-label="Calculation result"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
          <button
            type="button"
            className="btn btn-subtle net01-quiet"
            onClick={handleCopyJson}
            disabled={!result?.ok || locked}
          >
            Copy JSON
          </button>
        </div>

        {!result && linkNotice?.kind === 'error' && (
          <div className="diagnostic-list" role="alert">
            <div className="diagnostic diagnostic-error">
              <DiagnosticText code="INVALID_HASH" message={linkNotice.text} />
            </div>
          </div>
        )}

        {!result && linkNotice?.kind !== 'error' && (
          <p className="muted-copy" role="status" aria-live="polite">
            {linkNotice?.text ?? 'Enter an IPv4 CIDR block or click Try a sample.'}
          </p>
        )}

        {result && !result.ok && (
          <div className="diagnostic-list" role="alert">
            {result.diagnostics.map((d, idx) => (
              <div key={`${d.code}-${idx}`} className="diagnostic diagnostic-error">
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </div>
            ))}
          </div>
        )}

        <StaleNotice stale={stale} />
        {result && result.ok && (
          <CidrResultView
            locked={locked}
            output={result.output}
            diagnostics={result.diagnostics}
            onSplit={() => sendNetwork(result.output)}
            onPick={(p) => pickPrefix(result.output, p)}
          />
        )}

        <p className="visually-hidden" role="status" data-field="resultStatus">
          {resultStatus}
        </p>

        <p className="toast-status" role="status" aria-live="polite">
          {copyMessage}
        </p>
      </section>
    </div>
  );
}

export default Net01ToolUi;
