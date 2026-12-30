import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ChartFrame, colorClass } from '@dataopskit/charts';
import { layoutIntervals } from '@dataopskit/charts/geometry';
import { decodeToolHash, watchSharedLinks, encodeToolHash, executeTool, sessionStore, takeHandoff, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { useShareConsent } from '@dataopskit/core/share-consent';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { belowScale, overlapMaps, splitMap, visibleShareInput, type AddressMap, type MapRegion } from './logic.ts';
import type {
  AggregateOutput,
  Cloud,
  Mode,
  Net03Input,
  Net03Options,
  Net03Output,
  OverlapOutput,
  OverlapRelation,
  SplitBy,
  SplitOutput,
} from './logic.ts';
import { net03Tool } from './tool.ts';
import {
  CodeBlock,
  DiagnosticText,
  FieldError,
  LabelRow,
  LiveStatus,
  ResultCue,
  RunShortcut,
  StaleNotice,
  useResultCue,
} from '@dataopskit/ui';

const SAMPLE = net03Tool.sample;

const RUN_LABEL: Record<Mode, string> = {
  overlap: 'Find overlaps',
  split: 'Plan subnets',
  aggregate: 'Aggregate CIDRs',
};

const RELATION_LABEL: Record<OverlapRelation, string> = {
  duplicate: 'Duplicate',
  'a-contains-b': 'Contains',
  'b-contains-a': 'Contains',
  partial: 'Partial',
};

const CLOUD_LABEL: Record<Cloud, string> = {
  none: 'None (network and broadcast only)',
  aws: 'AWS VPC (5 reserved)',
  azure: 'Azure VNet (5 reserved)',
  gcp: 'Google Cloud VPC (4 reserved)',
};

/** Exact decimal count with thousands separators. Counts arrive as strings (they can exceed 2^53). */
function count(value: string): string {
  return BigInt(value).toLocaleString('en-US');
}

/** Options as the form holds them: number fields stay text until a run. */
interface FormOptions {
  mode: Mode;
  splitBy: SplitBy;
  count: string;
  prefix: string;
  cloud: Cloud;
  strictHostBits: boolean;
}

function toFormOptions(o: Net03Options): FormOptions {
  return { ...o, count: String(o.count), prefix: String(o.prefix) };
}

/** The run's options. Hidden number fields fall back to the sample so they cannot block a run. */
function toOptions(f: FormOptions): Net03Options {
  const num = (text: string, active: boolean, fallback: number) => {
    const n = text.trim() === '' ? Number.NaN : Number(text.trim());
    return active || Number.isInteger(n) ? n : fallback;
  };
  const splitting = f.mode === 'split';
  return {
    mode: f.mode,
    splitBy: f.splitBy,
    count: num(f.count, splitting && f.splitBy === 'count', SAMPLE.options.count),
    prefix: num(f.prefix, splitting && f.splitBy === 'prefix', SAMPLE.options.prefix),
    cloud: f.cloud,
    strictHostBits: f.strictHostBits,
  };
}

function asText(out: Net03Output): string {
  if (out.mode === 'aggregate') return [...out.ipv4, ...out.ipv6].join('\n');
  if (out.mode === 'split') return out.subnets.map((s) => (s.label ? `${s.cidr}\t${s.label}` : s.cidr)).join('\n');
  return out.pairs.map((p) => `${p.summary} Shared: ${p.overlap}`).join('\n');
}

function Diagnostics({ items }: { items: Diagnostic[] }) {
  if (items.length === 0) return null;
  return (
    <div className="diagnostic-list" data-field="diagnostics">
      {items.map((d, i) => (
        <p key={`${d.code}-${i}`} className={`diagnostic diagnostic-${d.level}`}>
          <DiagnosticText code={d.code} message={d.message} level={d.level} />
        </p>
      ))}
    </div>
  );
}

const MAP_WIDTH = 560;
const LANE_HEIGHT = 18;
const LANE_GAP = 4;
const MIN_PX = 3;

/** Hands ChartFrame's active item up to the map, which has no other way to read it. */
function ActiveSync({ value, onChange }: { value: number | null; onChange: (v: number | null) => void }) {
  useEffect(() => onChange(value), [value, onChange]);
  return null;
}

function regionText(r: MapRegion, small: boolean, copyable: boolean): string {
  const size = count((r.end - r.start).toString());
  const what =
    r.kind === 'subnet'
      ? `Subnet ${r.ref}${r.label ? ` ${r.label}` : ''}: ${r.text}, ${size} addresses`
      : r.kind === 'free'
        ? `Unused: ${r.text}, ${size} addresses${copyable ? '. Click or press Enter to copy it' : ''}`
        : `Line ${r.ref}${r.label ? ` ${r.label}` : ''}: ${r.text}, ${size} addresses`;
  return small ? `${what} (drawn wider than scale).` : `${what}.`;
}

/**
 * A strip of one address span (#139): blocks to scale, one lane per nesting level, overlaps
 * hatched, unused space dashed and copyable. Hover or arrow keys read each region; the map
 * reports the active region's key so the table below can highlight its row.
 */
function AddressMapView({
  map,
  title,
  desc,
  onActive,
  onCopy,
}: {
  map: AddressMap;
  title: string;
  desc: string;
  onActive: (key: string | null) => void;
  onCopy?: (r: MapRegion) => void;
}) {
  const hatch = `net03-hatch-${useId().replace(/[^\w-]/g, '')}`;
  const report = useCallback((i: number | null) => onActive(i === null ? null : (map.regions[i]?.key ?? null)), [map, onActive]);
  const layout = layoutIntervals(
    map.regions.map((r) => ({ key: r.key, label: r.label, start: r.start, end: r.end, lane: r.lane })),
    { start: map.start, end: map.end },
    { width: MAP_WIDTH, minWidth: MIN_PX },
  );
  const box = new Map(layout.blocks.map((b) => [b.key, b]));
  const small = map.regions.map((r) => belowScale(r, map, MAP_WIDTH, MIN_PX));
  const smallCount = small.filter(Boolean).length;
  const height = map.lanes * (LANE_HEIGHT + LANE_GAP) - LANE_GAP;
  // Enter or Space on an unused range copies it (ChartFrame's onActivate); a click does too.
  const activate = onCopy
    ? (i: number) => {
        const r = map.regions[i];
        if (r?.kind === 'free') onCopy(r);
      }
    : undefined;

  return (
    <div className="net03-map">
      <div className="net03-map-ends mono" aria-hidden="true">
        <span>{map.first}</span>
        <span>{map.last}</span>
      </div>
      <ChartFrame title={title} desc={desc} width={MAP_WIDTH} height={height} items={map.regions.map((r, i) => regionText(r, small[i]!, !!onCopy))} grid onActivate={activate}>
        {(active, set) => (
          <>
            <ActiveSync value={active} onChange={report} />
            <defs>
              <pattern id={hatch} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
                <line className="dok-viz-hatchline" x1="0" y1="0" x2="0" y2="6" />
              </pattern>
            </defs>
            {map.regions.map((r, i) => {
              const b = box.get(r.key);
              if (!b) return null;
              const on = active === i ? ' dok-viz-active' : '';
              const cls =
                r.kind === 'free' ? `dok-viz-gap net03-free${on}` : `dok-viz-mark ${colorClass(r.kind === 'subnet' ? (r.ref ?? 1) - 1 : i)}${on}`;
              return (
                <rect
                  key={r.key}
                  className={cls}
                  data-region={r.text}
                  x={b.x}
                  y={r.lane * (LANE_HEIGHT + LANE_GAP)}
                  width={b.width}
                  height={LANE_HEIGHT}
                  onPointerEnter={() => set(i)}
                  onClick={r.kind === 'free' && onCopy ? () => onCopy(r) : undefined}
                />
              );
            })}
            {layout.overlaps.map((o, i) => (
              <rect key={`o${i}`} className="dok-viz-overlap net03-overlap" x={o.x} y={0} width={Math.max(o.width, 1)} height={height} fill={`url(#${hatch})`} />
            ))}
          </>
        )}
      </ChartFrame>
      {(smallCount > 0 || map.omitted > 0) && (
        <p className="net03-map-note">
          {smallCount > 0 &&
            `Not to scale: ${smallCount} small ${smallCount === 1 ? 'block is' : 'blocks are'} drawn ${MIN_PX} px wide so ${smallCount === 1 ? 'it stays' : 'they stay'} visible. `}
          {map.omitted > 0 &&
            `${BigInt(map.omittedCount).toLocaleString('en-US')} more ${map.omittedCount === '1' ? 'block is' : 'blocks are'}${map.omittedInTable === false ? '' : ' in the table but'} not drawn.`}
        </p>
      )}
    </div>
  );
}

function OverlapMaps({ out, onActive }: { out: OverlapOutput; onActive: (line: number | null) => void }) {
  const { maps, omittedMaps } = overlapMaps(out);
  const [keys, setKeys] = useState<Record<number, string | null>>({});
  useEffect(() => {
    const key = Object.values(keys).find((k) => k) ?? null;
    onActive(key ? Number(key.slice(1)) : null);
  }, [keys, onActive]);
  if (!maps.length) return null;
  return (
    <div className="net03-maps" data-field="overlapMap">
      <h3 className="net03-heading">Overlap map</h3>
      <p className="field-hint">Each group of overlapping entries, to scale within its own span. Hatching marks shared addresses.</p>
      {maps.map((m, i) => (
        <AddressMapView
          key={`${m.family}-${m.first}`}
          map={m}
          title={`Overlapping entries from ${m.first} to ${m.last}`}
          desc={`${m.regions.length} entries in ${m.lanes} ${m.lanes === 1 ? 'row' : 'rows'}; a lower row is nested in or overlaps a row above.`}
          onActive={(k) => setKeys((prev) => (prev[i] === k ? prev : { ...prev, [i]: k }))}
        />
      ))}
      {omittedMaps > 0 && (
        <p className="net03-map-note">
          {omittedMaps} more overlapping {omittedMaps === 1 ? 'group is' : 'groups are'} in the table but not drawn.
        </p>
      )}
    </div>
  );
}

function OverlapResult({ out }: { out: OverlapOutput }) {
  const [activeLine, setActiveLine] = useState<number | null>(null);
  return (
    <>
      <dl className="kv-grid">
        <div className="kv-item">
          <dt>Entries</dt>
          <dd className="mono" data-field="entryCount">
            {out.entries.length} ({out.ipv4Count} IPv4, {out.ipv6Count} IPv6)
          </dd>
        </div>
        <div className="kv-item">
          <dt>Overlapping pairs</dt>
          <dd className="mono" data-field="pairCount">
            {out.pairCount.toLocaleString('en-US')}
          </dd>
        </div>
        <div className="kv-item kv-wide">
          <dt>Breakdown</dt>
          <dd data-field="breakdown">
            {out.duplicateCount} duplicate, {out.containmentCount} contained, {out.partialCount} partial
          </dd>
        </div>
      </dl>
      <OverlapMaps out={out} onActive={setActiveLine} />
      {out.pairCount === 0 ? (
        <p className="result-note" data-field="noOverlaps">
          No overlaps among {out.entries.length} {out.entries.length === 1 ? 'entry' : 'entries'}. Adjacent blocks
          that only touch do not overlap.
        </p>
      ) : (
        <div className="net03-table-wrap table-scroll-edges" role="region" aria-label="Overlapping pairs table" tabIndex={0}>
          <table className="net03-table" data-field="pairs">
            <caption>
              Overlapping pairs{out.pairsTruncated ? ` (first ${out.pairs.length.toLocaleString('en-US')})` : ''}
            </caption>
            <thead>
              <tr>
                <th scope="col">Relation</th>
                <th scope="col">Finding</th>
                <th scope="col">Shared range</th>
                <th scope="col">Addresses</th>
              </tr>
            </thead>
            <tbody>
              {out.pairs.map((p) => (
                <tr
                  key={`${p.a.line}-${p.b.line}`}
                  data-relation={p.relation}
                  className={activeLine !== null && (p.a.line === activeLine || p.b.line === activeLine) ? 'is-active' : undefined}
                >
                  <th scope="row">{RELATION_LABEL[p.relation]}</th>
                  <td>
                    {p.summary}
                    <span className="net03-sub mono">
                      {p.a.text} · {p.b.text}
                    </span>
                  </td>
                  <td className="mono">{p.overlap}</td>
                  <td className="mono">{count(p.overlapSize)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <details className="raw-json">
        <summary>Parsed entries ({out.entries.length})</summary>
        <div className="net03-table-wrap table-scroll-edges" role="region" aria-label="Parsed entries table" tabIndex={0}>
          <table className="net03-table">
            <caption>Each line as read, in canonical form</caption>
            <thead>
              <tr>
                <th scope="col">Line</th>
                <th scope="col">Label</th>
                <th scope="col">Network</th>
                <th scope="col">First</th>
                <th scope="col">Last</th>
                <th scope="col">Addresses</th>
              </tr>
            </thead>
            <tbody>
              {out.entries.map((e) => (
                <tr key={e.line}>
                  <th scope="row">{e.line}</th>
                  <td>{e.label}</td>
                  <td className="mono">{e.text}</td>
                  <td className="mono">{e.first}</td>
                  <td className="mono">{e.last}</td>
                  <td className="mono">{count(e.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

function AggregateResult({ out, locked }: { out: AggregateOutput; locked: boolean }) {
  const all = [...out.ipv4, ...out.ipv6];
  return (
    <>
      <dl className="kv-grid">
        <div className="kv-item">
          <dt>Input entries</dt>
          <dd className="mono" data-field="inputCount">
            {out.inputCount}
          </dd>
        </div>
        <div className="kv-item">
          <dt>Covering CIDRs</dt>
          <dd className="mono" data-field="outputCount">
            {out.outputCount}
          </dd>
        </div>
        <div className="kv-item">
          <dt>IPv4 addresses</dt>
          <dd className="mono" data-field="ipv4Addresses">
            {count(out.ipv4Addresses)}
          </dd>
        </div>
        <div className="kv-item">
          <dt>IPv6 addresses</dt>
          <dd className="mono" data-field="ipv6Addresses">
            {count(out.ipv6Addresses)}
          </dd>
        </div>
      </dl>
      <p className="result-note">
        Exact cover: the CIDRs below contain every input address and no others. {out.redundantCount} input{' '}
        {out.redundantCount === 1 ? 'entry was' : 'entries were'} already covered by others.
      </p>
      <CodeBlock className="mono" data-field="aggregate" label="Covering CIDRs" disabled={locked} text={all.join('\n')} />
    </>
  );
}

/** `onCopy` is left out while the result no longer matches the input, so nothing in it copies (#81). */
function SplitResult({ out, onCopy }: { out: SplitOutput; onCopy?: (r: MapRegion) => void }) {
  const hosts = out.splitBy === 'hosts';
  const map = splitMap(out);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  return (
    <>
      <dl className="kv-grid">
        <div className="kv-item">
          <dt>Block</dt>
          <dd className="mono" data-field="block">
            {out.block}
          </dd>
        </div>
        <div className="kv-item">
          <dt>Subnets</dt>
          <dd className="mono" data-field="subnetCount">
            {count(out.subnetCount)}
            {out.subnetPrefix !== null ? ` × /${out.subnetPrefix}` : ''}
          </dd>
        </div>
        <div className="kv-item">
          <dt>Used addresses</dt>
          <dd className="mono" data-field="usedAddresses">
            {count(out.usedAddresses)} of {count(out.blockSize)}
          </dd>
        </div>
        <div className="kv-item">
          <dt>Unused addresses</dt>
          <dd className="mono" data-field="unusedAddresses">
            {count(out.unusedAddresses)}
          </dd>
        </div>
        <div className="kv-item kv-wide">
          <dt>Usable hosts</dt>
          <dd data-field="usableRule">{out.usableRule}</dd>
        </div>
      </dl>
      {map && (
        <div className="net03-maps" data-field="splitMap">
          <h3 className="net03-heading">Address map</h3>
          <AddressMapView
            map={map}
            title={`Address map of ${out.block}`}
            desc={`${out.subnets.length} planned subnets and ${out.unused.length} unused ${out.unused.length === 1 ? 'range' : 'ranges'}, to scale, in address order.`}
            onActive={setActiveKey}
            onCopy={onCopy}
          />
        </div>
      )}
      <div className="net03-table-wrap table-scroll-edges" role="region" aria-label="Planned subnets table" tabIndex={0}>
        <table className="net03-table" data-field="subnets">
          <caption>
            Planned subnets
            {out.subnetsTruncated ? ` (first ${out.subnets.length.toLocaleString('en-US')})` : ''}
            {hosts ? ', largest first' : ''}
          </caption>
          <thead>
            <tr>
              <th scope="col">#</th>
              {hosts && <th scope="col">Name</th>}
              <th scope="col">CIDR</th>
              <th scope="col">First – last</th>
              <th scope="col">Addresses</th>
              <th scope="col">Usable</th>
              {hosts && <th scope="col">Requested</th>}
            </tr>
          </thead>
          <tbody>
            {out.subnets.map((s) => (
              <tr key={s.index} className={activeKey === `s${s.index}` ? 'is-active' : undefined}>
                <th scope="row">{s.index}</th>
                {hosts && <td>{s.label}</td>}
                <td className="mono">{s.cidr}</td>
                <td className="mono">
                  {s.first} – {s.last}
                </td>
                <td className="mono">{count(s.size)}</td>
                <td className="mono">{count(s.usable)}</td>
                {hosts && <td className="mono">{s.requested === null ? '' : count(s.requested)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3 className="net03-heading">Unused space</h3>
      {out.unused.length === 0 ? (
        <p className="muted-copy" data-field="unused">
          None: the subnets fill the block.
        </p>
      ) : (
        <CodeBlock className="mono" data-field="unused" label="Unused space as CIDRs" disabled={!onCopy} text={out.unused.join('\n')} />
      )}
    </>
  );
}

export function Net03ToolUi() {
  const modeId = useId();
  const listId = useId();
  const listHintId = useId();
  const blockId = useId();
  const splitById = useId();
  const countId = useId();
  const prefixId = useId();
  const hostsId = useId();
  const hostsHintId = useId();
  const cloudId = useId();
  const strictId = useId();
  const shareId = useId();
  const errorId = useId();

  const [input, setInput] = useState<Net03Input>(SAMPLE.input);
  const [form, setForm] = useState<FormOptions>(toFormOptions(SAMPLE.options));
  const [result, setResult] = useState<ToolResult<Net03Output> | null>(null);
  const consent = useShareConsent();
  const [message, setMessage] = useState('');
  const [linkError, setLinkError] = useState('');
  /** Errors from a live run, shown under the inputs while the last valid result stays (#6). */
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const runId = useRef(0);

  // Live results (#6): run once typing pauses. With no CIDRs (or no block to split) it just
  // clears the errors.
  const live = useLiveRun(() => {
    const blank = form.mode === 'split' ? !input.block.trim() : !input.list.trim();
    if (blank) {
      runId.current++;
      setFieldErrors([]);
      setResult(null);
    } else void run(input, form, 'live');
  }, [input.list, input.block, input.hosts, form.mode, form.splitBy, form.count, form.prefix, form.cloud, form.strictHostBits]);

  /** Fills the form without a live run: a link or a handoff waits for one explicit run (D-012, #6). */
  function holdForExplicitRun() {
    live.pause();
    runId.current++;
    setFieldErrors([]);
  }

  /** Fills the form from a #state= link and returns true, or returns false when there is none. Never runs. */
  function restoreLink(hash: string, onValid?: () => void): boolean {
    const decoded = decodeToolHash(net03Tool, hash);
    // A link that can't be read changes nothing and says so in an alert; `onValid` runs only once
    // the link has been read.
    if (!decoded.ok) {
      setLinkError(`${decoded.message} Nothing was loaded from it, and nothing ran.`);
      return true;
    }
    setLinkError('');
    onValid?.();
    if (!decoded.input && !decoded.options) return false;
    holdForExplicitRun();
    const nextMode = decoded.options?.mode ?? SAMPLE.options.mode;
    if (decoded.options) setForm(toFormOptions(decoded.options));
    if (decoded.input) {
      setInput(decoded.input);
      consent.reset();
    }
    setMessage(`Loaded ${decoded.input ? 'the input' : 'the settings'} from the link. Select ${RUN_LABEL[nextMode]} to run.`);
    return true;
  }

  useEffect(() => {
    // Another link pasted into this tab changes only the fragment, so the page doesn't reload (#172).
    const unwatch = watchSharedLinks((hash) => {
      restoreLink(hash, () => setResult(null));
    });
    // A value sent from another tool (#128) is read once and deleted; a #state= link wins over it.
    const handoff = takeHandoff(sessionStore(), net03Tool);
    if (restoreLink(location.hash)) return unwatch;
    if (!handoff.ok) {
      setMessage(`${handoff.message} (${handoff.code})`);
    } else if (handoff.handoff) {
      const { input: sent, options, what } = handoff.handoff;
      holdForExplicitRun();
      setInput(sent);
      setForm(toFormOptions(options));
      setMessage(`Filled in with ${what ?? 'a value from another tool'}. Select ${RUN_LABEL[options.mode]} to run.`);
    } else {
      // No link and no hand-off: show the sample's result, as a manual run so no live run follows.
      void run(SAMPLE.input, toFormOptions(SAMPLE.options));
    }
    return unwatch;
  }, []);

  // An edit keeps the result until the live run replaces it (#6).
  function editInput(next: Partial<Net03Input>) {
    setInput((prev) => ({ ...prev, ...next }));
    setMessage('');
  }

  function editForm(next: Partial<FormOptions>) {
    setForm((prev) => ({ ...prev, ...next }));
    setMessage('');
  }

  /**
   * A manual run (the button, Ctrl+Enter, Try a sample) replaces the result, errors included. A
   * live run that fails keeps the last valid result and shows the errors under the inputs.
   */
  async function run(nextInput = input, nextForm = form, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') {
      live.handled([nextInput.list, nextInput.block, nextInput.hosts, nextForm.mode, nextForm.splitBy, nextForm.count, nextForm.prefix, nextForm.cloud, nextForm.strictHostBits]);
      // Only here: a live run must not wipe "Link copied" when the copy comes right after an edit.
      setMessage('');
    }
    const id = ++runId.current;
    setLinkError('');
    const res = await executeTool(net03Tool, nextInput, toOptions(nextForm));
    if (id !== runId.current) return;
    if (mode === 'live' && !res.ok) {
      setFieldErrors(res.diagnostics);
      setResult((current) => (current?.ok ? current : null));
      return;
    }
    setFieldErrors([]);
    setResult(res);
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    cue.arm(run());
  }

  function submitOnCtrlEnter(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      cue.arm(run());
    }
  }

  /** Only the fields of the current mode are on the page, so undo covers those. */
  function replaceInput(next: Net03Input) {
    replaceFieldText(listId, next.list);
    replaceFieldText(blockId, next.block);
    replaceFieldText(hostsId, next.hosts);
  }

  function trySample() {
    const nextForm = { ...toFormOptions(SAMPLE.options), mode: form.mode };
    replaceInput(SAMPLE.input);
    setInput(SAMPLE.input);
    consent.reset();
    setForm(nextForm);
    cue.arm(run(SAMPLE.input, nextForm));
  }

  function clear() {
    replaceInput({ list: '', block: '', hosts: '' });
    live.handled(['', '', '', form.mode, form.splitBy, form.count, form.prefix, form.cloud, form.strictHostBits]);
    runId.current++;
    setFieldErrors([]);
    setInput({ list: '', block: '', hosts: '' });
    setResult(null);
    setMessage('');
    consent.reset();
  }

  async function copy(value: string, note: string) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage(note);
    } catch {
      setMessage('Clipboard unavailable. Select and copy the output manually.');
    }
  }

  async function share() {
    const options = toOptions(form);
    // A task or split-mode switch can leave previous values in hidden fields. Only share the active inputs.
    const visible = visibleShareInput(input, options);
    const encoded = encodeToolHash(
      net03Tool,
      { input: consent.included ? visible : undefined, options },
      { includeInput: consent.included },
    );
    if (!encoded.ok) {
      setMessage(
        encoded.code === 'HASH_TOO_LARGE'
          ? 'The input is too large for a link. Share it as a file instead, or untick "Include my input".'
          : encoded.message,
      );
      return;
    }
    await copy(
      location.origin + location.pathname + encoded.hash,
      encoded.includesInput ? 'Link copied with your input.' : 'Link copied without your input.',
    );
  }

  const output = result?.ok ? result.output : null;
  const { mode, splitBy } = form;
  const invalid = fieldErrors.length > 0;
  // A kept result is marked while a change waits to run or the input has errors, and nothing in it
  // can be copied until it matches the input again (#81).
  const stale = invalid && !!output;
  const locked = live.pending || stale;
  const cue = useResultCue({ ready: !!output && !locked });

  return (
    <div className="tool-workbench" data-tool-id="NET-03">
      <form className="tool-panel" onSubmit={submit} noValidate>
        <div className="field-group">
          <label className="field-label" htmlFor={modeId}>
            Task
          </label>
          <select
            id={modeId}
            className="text-input"
            value={mode}
            onChange={(e) => editForm({ mode: e.target.value as Mode })}
          >
            <option value="overlap">Find overlaps in a list</option>
            <option value="split">Split a block into subnets</option>
            <option value="aggregate">Aggregate a list into the fewest CIDRs</option>
          </select>
        </div>

        {mode !== 'split' && (
          <div className="field-group">
            <LabelRow sample={input.list === SAMPLE.input.list}>
              <label className="field-label" htmlFor={listId}>
                CIDR list
              </label>
            </LabelRow>
            <textarea
              id={listId}
              ref={consent.field}
              className="text-input mono net03-textarea"
              rows={12}
              value={input.list}
              onChange={(e) => editInput({ list: e.target.value })}
              onKeyDown={submitOnCtrlEnter}
              aria-describedby={invalid ? `${listHintId} ${errorId}` : listHintId}
              aria-invalid={invalid || undefined}
              spellCheck={false}
              autoComplete="off"
              placeholder="10.0.0.0/16 vpc-prod"
            />
            <p className="field-hint" id={listHintId}>
              One per line: a CIDR, a range (10.0.0.5-10.0.0.20) or an address, with an optional label before or
              after. IPv4 and IPv6 can mix. # starts a comment.
            </p>
            <FieldError id={errorId} problems={fieldErrors} />
          </div>
        )}

        {mode === 'split' && (
          <>
            <div className="field-group">
              <LabelRow sample={input.block === SAMPLE.input.block}>
                <label className="field-label" htmlFor={blockId}>
                  Block to split
                </label>
              </LabelRow>
              <input
                id={blockId}
                ref={consent.field}
                className="text-input mono"
                type="text"
                value={input.block}
                onChange={(e) => editInput({ block: e.target.value })}
                aria-describedby={invalid ? errorId : undefined}
                aria-invalid={invalid || undefined}
                spellCheck={false}
                autoComplete="off"
                placeholder="10.20.0.0/16"
              />
              {/* Every split error shows here, under the block, whichever setting it is about. */}
              <FieldError id={errorId} problems={fieldErrors} />
            </div>
            <div className="field-group">
              <label className="field-label" htmlFor={splitById}>
                Split by
              </label>
              <select
                id={splitById}
                className="text-input"
                value={splitBy}
                onChange={(e) => editForm({ splitBy: e.target.value as SplitBy })}
              >
                <option value="hosts">Host counts (largest first)</option>
                <option value="count">Number of equal subnets</option>
                <option value="prefix">Subnet prefix length</option>
              </select>
            </div>
            {splitBy === 'count' && (
              <div className="field-group">
                <label className="field-label" htmlFor={countId}>
                  Number of subnets
                </label>
                <input
                  id={countId}
                  className="text-input mono net03-short"
                  type="text"
                  inputMode="numeric"
                  value={form.count}
                  onChange={(e) => editForm({ count: e.target.value })}
                  autoComplete="off"
                />
              </div>
            )}
            {splitBy === 'prefix' && (
              <div className="field-group">
                <label className="field-label" htmlFor={prefixId}>
                  Subnet prefix length
                </label>
                <input
                  id={prefixId}
                  className="text-input mono net03-short"
                  type="text"
                  inputMode="numeric"
                  value={form.prefix}
                  onChange={(e) => editForm({ prefix: e.target.value })}
                  autoComplete="off"
                />
              </div>
            )}
            {splitBy === 'hosts' && (
              <div className="field-group">
                <LabelRow sample={input.hosts === SAMPLE.input.hosts}>
                  <label className="field-label" htmlFor={hostsId}>
                    Hosts per subnet
                  </label>
                </LabelRow>
                <textarea
                  id={hostsId}
                  ref={consent.field}
                  className="text-input mono net03-textarea"
                  rows={6}
                  value={input.hosts}
                  onChange={(e) => editInput({ hosts: e.target.value })}
                  onKeyDown={submitOnCtrlEnter}
                  aria-describedby={hostsHintId}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="app 500"
                />
                <p className="field-hint" id={hostsHintId}>
                  One subnet per line: a name and the hosts it needs. Each gets the smallest aligned block that fits.
                </p>
              </div>
            )}
            <div className="field-group">
              <label className="field-label" htmlFor={cloudId}>
                Reserved addresses
              </label>
              <select
                id={cloudId}
                className="text-input"
                value={form.cloud}
                onChange={(e) => editForm({ cloud: e.target.value as Cloud })}
              >
                {(Object.keys(CLOUD_LABEL) as Cloud[]).map((c) => (
                  <option key={c} value={c}>
                    {CLOUD_LABEL[c]}
                  </option>
                ))}
              </select>
            </div>
          </>
        )}

        <label className="checkbox-row" htmlFor={strictId}>
          <input
            id={strictId}
            type="checkbox"
            checked={form.strictHostBits}
            onChange={(e) => editForm({ strictHostBits: e.target.checked })}
          />
          <span>Reject host bits (10.0.0.1/24 is an error, not a warning)</span>
        </label>

        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            {RUN_LABEL[mode]}
          </button>
          <button type="button" className="btn" onClick={trySample}>
            Try a sample
          </button>
          <button type="button" className="btn" onClick={clear}>
            Clear
          </button>
          {(mode !== 'split' || splitBy === 'hosts') && <RunShortcut />}
        </div>
        <ResultCue cue={cue} />
        <p className="field-hint">
          For one IPv4 block, use the <a href="/tools/ipv4-cidr-calculator/">IPv4 CIDR Calculator</a>.
        </p>

        <div className="share-box">
          <div className="share-row">
            <button type="button" className="btn btn-subtle" onClick={() => void share()}>
              Copy share link
            </button>
            <label className="checkbox-row checkbox-small" htmlFor={shareId}>
              <input
                id={shareId}
                type="checkbox"
                checked={consent.included}
                onChange={(e) => consent.set(e.target.checked)}
              />
              <span>Include my input in link</span>
            </label>
          </div>
          {consent.included ? (
            <p className="share-warning">
              Anyone with the link can read your CIDRs and labels. Links may appear in history or chat logs.
            </p>
          ) : (
            <p className="field-hint">
              Links keep the task and settings, not your CIDRs. Opened links wait for you to run them.
            </p>
          )}
        </div>
      </form>

      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="CIDR planner result"
        data-live={live.pending ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={live.pending} stale={stale} />
          <div className="button-row">
            <button
              type="button"
              className="btn btn-subtle"
              disabled={!output || locked}
              onClick={() => output && void copy(asText(output), 'Result copied as text.')}
            >
              Copy as text
            </button>
            <button
              type="button"
              className="btn btn-subtle"
              disabled={!output || locked}
              onClick={() => output && void copy(JSON.stringify(output, null, 2), 'JSON result copied.')}
            >
              Copy JSON
            </button>
          </div>
        </div>

        {!result && (
          <p className="muted-copy">
            Choose a task and enter CIDRs: the result shows as you type, or select {RUN_LABEL[mode]}. Nothing leaves
            this page.
          </p>
        )}

        {result && !result.ok && (
          <div className="diagnostic-list" role="alert">
            {result.diagnostics.map((d, i) => (
              <p key={`${d.code}-${i}`} className={`diagnostic diagnostic-${d.level === 'error' ? 'error' : d.level}`}>
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}

        <StaleNotice stale={stale} />
        {result?.ok && output && (
          <div className="result-content" data-result-mode={output.mode}>
            <Diagnostics items={result.diagnostics} />
            {output.mode === 'overlap' && <OverlapResult out={output} />}
            {output.mode === 'aggregate' && <AggregateResult out={output} locked={locked} />}
            {output.mode === 'split' && (
              <SplitResult out={output} onCopy={locked ? undefined : (r) => void copy(r.text, `Copied unused range ${r.text}.`)} />
            )}
            <details className="raw-json">
              <summary>Raw JSON output</summary>
              <CodeBlock className="mono" label="Raw JSON output" copyLabel="Copy raw JSON" disabled={locked} text={JSON.stringify(output, null, 2)} />
            </details>
          </div>
        )}

        {linkError && (
          <div className="diagnostic-list" role="alert">
            <p className="diagnostic diagnostic-error">
              <DiagnosticText code="INVALID_HASH" message={linkError} />
            </p>
          </div>
        )}
        <p className="toast-status" role="status" aria-live="polite">
          {message}
        </p>
      </section>
    </div>
  );
}

export default Net03ToolUi;
