import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { executeTool, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import {
  CodeBlock,
  COPY_MESSAGES,
  copyText,
  DiagnosticText,
  FieldError,
  LabelRow,
  LiveStatus,
  ResultCue,
  RunShortcut,
  StaleNotice,
  useResultCue,
} from '@dataopskit/ui';
import {
  groupValues,
  liveSized,
  PREVIEW_LIMIT,
  RESULT_GROUP_LABELS,
  RESULT_GROUPS,
  type CompareListsInput,
  type CompareListsOptions,
  type CompareListsOutput,
  type NearMatchReason,
  type ResultGroup,
} from './logic.ts';
import {
  SQL_LIST_DIALECT_LABELS,
  SQL_LIST_DIALECTS,
  type SqlListDialect,
  type SqlListFormat,
  type SqlValueType,
} from '@dataopskit/sql-list';
import { dat21Tool, DEFAULT_INPUT, DEFAULT_OPTIONS } from './tool.ts';

const EMPTY_INPUT: CompareListsInput = { listA: '', listB: '' };

const REASON_LABELS: Readonly<Record<NearMatchReason, string>> = {
  case: 'Case differs',
  spaces: 'Surrounding spaces differ',
  'case-and-spaces': 'Case and surrounding spaces differ',
};

function liveDeps(input: CompareListsInput, options: CompareListsOptions): unknown[] {
  return [
    input.listA,
    input.listB,
    options.ignoreCase,
    options.trimWhitespace,
    options.sqlGroup,
    options.sqlDialect,
    options.sqlFormat,
    options.sqlValueType,
    options.sqlDeduplicate,
    options.sqlSkipNulls,
  ];
}

function downloadTextFile(filename: string, text: string) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Shows leading/trailing spaces explicitly in the near-match table so users can see them. */
function visibleSpaces(text: string): string {
  const lead = text.length - text.trimStart().length;
  const trail = text.length - text.trimEnd().length;
  if (lead === 0 && trail === 0) return text;
  return `${'·'.repeat(lead)}${text.trim()}${'·'.repeat(trail)}`;
}

export interface Dat21ToolUiProps {
  initialListA?: string;
}

export function Dat21ToolUi({ initialListA }: Dat21ToolUiProps) {
  const ids = useId();
  const [input, setInput] = useState<CompareListsInput>(
    initialListA !== undefined ? { listA: initialListA, listB: '' } : DEFAULT_INPUT,
  );
  const [options, setOptions] = useState<CompareListsOptions>(DEFAULT_OPTIONS);
  const [activeGroup, setActiveGroup] = useState<ResultGroup>('onlyA');
  const [result, setResult] = useState<ToolResult<CompareListsOutput> | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const runSeq = useRef(0);

  const canLive = liveSized(input.listA, input.listB);
  const live = useLiveRun(
    () => {
      if (!input.listA.trim() && !input.listB.trim()) {
        runSeq.current++;
        setResult(null);
        setFieldErrors([]);
        return;
      }
      void runCompare(input, options, 'live');
    },
    liveDeps(input, options),
    { enabled: canLive },
  );

  const stale = Boolean(result?.ok && fieldErrors.length > 0);
  const updating = live.pending || busy;
  const outputLocked = updating || stale;
  const cue = useResultCue({ ready: !!result?.ok && !outputLocked });

  async function runCompare(
    nextInput: CompareListsInput,
    nextOptions: CompareListsOptions,
    mode: 'manual' | 'live' = 'manual',
  ) {
    if (mode === 'manual') {
      live.handled(liveDeps(nextInput, nextOptions));
      setMessage('');
      setBusy(true);
    }
    const seq = ++runSeq.current;
    try {
      const res = await executeTool(dat21Tool, nextInput, nextOptions);
      if (seq !== runSeq.current) return;
      if (res.ok) {
        setResult(res);
        setFieldErrors([]);
        return;
      }
      if (mode === 'live' && result?.ok) {
        setFieldErrors(res.diagnostics);
        return;
      }
      setResult(res);
      setFieldErrors([]);
    } finally {
      if (seq === runSeq.current && mode === 'manual') {
        setBusy(false);
      }
    }
  }

  useEffect(() => {
    if (initialListA !== undefined) {
      live.pause();
      setMessage('Loaded your pasted list in List A. Add List B or select Compare lists to run.');
      return;
    }
    void runCompare(DEFAULT_INPUT, DEFAULT_OPTIONS, 'manual');
  }, []);

  function editInput(change: Partial<CompareListsInput>) {
    const next = { ...input, ...change };
    setInput(next);
    setMessage('');
    if (!liveSized(next.listA, next.listB)) {
      runSeq.current++;
      setResult(null);
      setFieldErrors([]);
    }
  }

  function editOptions(change: Partial<CompareListsOptions>) {
    const nextOptions: CompareListsOptions = { ...options, ...change };
    setOptions(nextOptions);
    setMessage('');
    if (!liveSized(input.listA, input.listB)) {
      const comparisonChanged =
        change.ignoreCase !== undefined || change.trimWhitespace !== undefined;
      if (comparisonChanged) {
        runSeq.current++;
        setBusy(false);
        setResult(null);
        setFieldErrors([]);
      } else if (result?.ok) {
        // Regenerate SQL immediately for SQL option changes so Copy SQL never serves stale output.
        void runCompare(input, nextOptions, 'manual');
      }
    }
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    cue.arm(runCompare(input, options, 'manual'));
  }

  function handleSample() {
    replaceFieldText(`${ids}-list-a`, DEFAULT_INPUT.listA);
    replaceFieldText(`${ids}-list-b`, DEFAULT_INPUT.listB);
    setInput(DEFAULT_INPUT);
    setOptions(DEFAULT_OPTIONS);
    setActiveGroup('onlyA');
    cue.arm(runCompare(DEFAULT_INPUT, DEFAULT_OPTIONS, 'manual'));
  }

  function handleClear() {
    replaceFieldText(`${ids}-list-a`, '');
    replaceFieldText(`${ids}-list-b`, '');
    runSeq.current++;
    live.handled(liveDeps(EMPTY_INPUT, options));
    setInput(EMPTY_INPUT);
    setResult(null);
    setFieldErrors([]);
    setMessage('');
  }

  async function handleCopyGroup(group: ResultGroup) {
    if (!result?.ok || outputLocked) return;
    const values = groupValues(result.output, group);
    if (values.length === 0) return;
    const outcome = await copyText(values.join('\n'));
    setMessage(
      outcome === 'copied'
        ? `Copied ${values.length.toLocaleString('en-US')} ${values.length === 1 ? 'value' : 'values'} (${RESULT_GROUP_LABELS[group]}).`
        : COPY_MESSAGES[outcome],
    );
  }

  function handleDownloadGroup(group: ResultGroup) {
    if (!result?.ok || outputLocked) return;
    const values = groupValues(result.output, group);
    if (values.length === 0) return;
    downloadTextFile(`list-${group}.txt`, `${values.join('\n')}\n`);
    setMessage(`Downloaded ${values.length.toLocaleString('en-US')} values (${RESULT_GROUP_LABELS[group]}).`);
  }

  const out = result?.ok ? result.output : null;
  const warnings = result?.ok ? result.diagnostics.filter((d) => d.level === 'warning') : [];
  const infos = result?.ok ? result.diagnostics.filter((d) => d.level === 'info') : [];
  const manualErrors = result && !result.ok ? result.diagnostics : [];
  const listAErrors = fieldErrors.filter((d) => d.path === 'listA' || !d.path);
  const listBErrors = fieldErrors.filter((d) => d.path === 'listB');

  const activeItems = out ? groupValues(out, activeGroup) : [];
  const previewItems = activeItems.slice(0, PREVIEW_LIMIT);

  return (
    <div className="dat21 tool-stack" data-tool-id="DAT-21">
      <form className="tool-panel" onSubmit={handleSubmit} noValidate>
        <div className="dat21-lists">
          <div className="field-group">
            <LabelRow sample={input.listA === DEFAULT_INPUT.listA}>
              <label className="field-label" htmlFor={`${ids}-list-a`}>
                List A (one value per line)
              </label>
            </LabelRow>
            <textarea
              id={`${ids}-list-a`}
              className="text-input mono dat21-textarea"
              rows={10}
              value={input.listA}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={listAErrors.length > 0 || undefined}
              aria-describedby={listAErrors.length > 0 ? `${ids}-err-a` : undefined}
              onChange={(e) => editInput({ listA: e.target.value })}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void runCompare(input, options, 'manual');
                }
              }}
            />
            <FieldError id={`${ids}-err-a`} problems={listAErrors} />
          </div>

          <div className="field-group">
            <LabelRow sample={input.listB === DEFAULT_INPUT.listB}>
              <label className="field-label" htmlFor={`${ids}-list-b`}>
                List B (one value per line)
              </label>
            </LabelRow>
            <textarea
              id={`${ids}-list-b`}
              className="text-input mono dat21-textarea"
              rows={10}
              value={input.listB}
              spellCheck={false}
              autoComplete="off"
              aria-invalid={listBErrors.length > 0 || undefined}
              aria-describedby={listBErrors.length > 0 ? `${ids}-err-b` : undefined}
              onChange={(e) => editInput({ listB: e.target.value })}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void runCompare(input, options, 'manual');
                }
              }}
            />
            <FieldError id={`${ids}-err-b`} problems={listBErrors} />
          </div>
        </div>

        <div className="dat21-options">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={options.ignoreCase}
              onChange={(e) => editOptions({ ignoreCase: e.target.checked })}
            />
            <span>Ignore case (A = a)</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={options.trimWhitespace}
              onChange={(e) => editOptions({ trimWhitespace: e.target.checked })}
            />
            <span>Trim surrounding spaces</span>
          </label>
        </div>

        <p className="field-hint">
          {canLive
            ? 'Compares exact text by default (007 and 7 differ) as you type. Blank lines are ignored and counted.'
            : 'Input is over 128 KiB — select Compare lists to run.'}
        </p>

        <div className="button-row">
          <button type="submit" className="btn btn-primary">
            Compare lists
          </button>
          <button type="button" className="btn" onClick={handleSample}>
            Try a sample
          </button>
          <button type="button" className="btn" onClick={handleClear}>
            Clear
          </button>
          <RunShortcut />
        </div>
        <ResultCue cue={cue} />
      </form>

      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="List comparison result"
        data-live={updating ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={updating} stale={stale} />
        </div>

        {manualErrors.length > 0 && (
          <div className="diagnostic-list" role="alert">
            {manualErrors.map((d) => (
              <p key={d.code} className="diagnostic diagnostic-error">
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}

        {!out && manualErrors.length === 0 && (
          <p className="muted-copy">Paste values into List A and List B, or select Try a sample.</p>
        )}

        {out && (
          <div className="result-content">
            <StaleNotice stale={stale} />

            <p className="dat21-meta" data-field="rules">
              Rules: {out.activeRules.join(' · ')}. List A: {out.statsA.nonBlankLines.toLocaleString('en-US')} lines (
              {out.statsA.uniqueCount.toLocaleString('en-US')} unique
              {out.statsA.blankLines > 0 ? `, ${out.statsA.blankLines} blank ignored` : ''}). List B:{' '}
              {out.statsB.nonBlankLines.toLocaleString('en-US')} lines ({out.statsB.uniqueCount.toLocaleString('en-US')}{' '}
              unique{out.statsB.blankLines > 0 ? `, ${out.statsB.blankLines} blank ignored` : ''}).
            </p>

            <dl className="kpi-grid">
              <div className="kpi-card">
                <dt className="kpi-label">Only in A</dt>
                <dd className="kpi-value mono" data-field="onlyA">
                  {out.onlyA.length.toLocaleString('en-US')}
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Only in B</dt>
                <dd className="kpi-value mono" data-field="onlyB">
                  {out.onlyB.length.toLocaleString('en-US')}
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">In both</dt>
                <dd className="kpi-value mono" data-field="both">
                  {out.both.length.toLocaleString('en-US')}
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Repeated in A / B</dt>
                <dd className="kpi-value mono" data-field="duplicates">
                  {out.duplicatesA.length.toLocaleString('en-US')} / {out.duplicatesB.length.toLocaleString('en-US')}
                </dd>
                <dd className="kpi-sub">
                  {out.statsA.duplicateExtraRows + out.statsB.duplicateExtraRows} extra rows
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Near matches</dt>
                <dd className="kpi-value mono" data-field="nearMatches">
                  {out.nearMatchCount.toLocaleString('en-US')}
                </dd>
                <dd className="kpi-sub">Case or space differences</dd>
              </div>
            </dl>

            {warnings.map((w, i) => (
              <p key={`${w.code}-${i}`} className="diagnostic diagnostic-warning" data-code={w.code}>
                <DiagnosticText code={w.code} message={w.message} level={w.level} />
              </p>
            ))}
            {infos.map((n, i) => (
              <p key={`${n.code}-${i}`} className="result-note" data-code={n.code}>
                {n.message}
              </p>
            ))}

            <div className="dat21-section">
              <h3>Groups</h3>
              <div className="dat21-tabs" role="tablist" aria-label="Comparison groups">
                {RESULT_GROUPS.map((g) => {
                  const len = groupValues(out, g).length;
                  const selected = g === activeGroup;
                  return (
                    <button
                      key={g}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={`btn btn-subtle${selected ? ' dat21-tab-active' : ''}`}
                      onClick={() => {
                        setActiveGroup(g);
                        editOptions({ sqlGroup: g });
                      }}
                    >
                      {RESULT_GROUP_LABELS[g]} ({len.toLocaleString('en-US')})
                    </button>
                  );
                })}
              </div>

              <div className="button-row">
                <button
                  type="button"
                  className="btn"
                  disabled={outputLocked || activeItems.length === 0}
                  onClick={() => void handleCopyGroup(activeGroup)}
                >
                  Copy {RESULT_GROUP_LABELS[activeGroup]}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={outputLocked || activeItems.length === 0}
                  onClick={() => handleDownloadGroup(activeGroup)}
                >
                  Download {RESULT_GROUP_LABELS[activeGroup]} (.txt)
                </button>
              </div>

              {activeItems.length === 0 ? (
                <p className="muted-copy">No values in {RESULT_GROUP_LABELS[activeGroup]}.</p>
              ) : activeGroup === 'dupA' || activeGroup === 'dupB' ? (
                <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Repeated values table">
                  <table className="studio-table">
                    <thead>
                      <tr>
                        <th scope="col">Value</th>
                        <th scope="col">Occurrences</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(activeGroup === 'dupA' ? out.duplicatesA : out.duplicatesB)
                        .slice(0, PREVIEW_LIMIT)
                        .map((d) => (
                          <tr key={d.value}>
                            <td className="mono">{visibleSpaces(d.value)}</td>
                            <td className="mono">{d.count.toLocaleString('en-US')}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Group values preview">
                  <table className="studio-table">
                    <thead>
                      <tr>
                        <th scope="col">#</th>
                        <th scope="col">{RESULT_GROUP_LABELS[activeGroup]}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {previewItems.map((val, idx) => (
                        <tr key={`${idx}-${val}`}>
                          <td className="mono">{idx + 1}</td>
                          <td className="mono">{visibleSpaces(val)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {activeItems.length > PREVIEW_LIMIT && (
                <p className="result-note">
                  Showing first {PREVIEW_LIMIT.toLocaleString('en-US')} of {activeItems.length.toLocaleString('en-US')}{' '}
                  values. Copy, Download and SQL include all values.
                </p>
              )}
            </div>

            {out.nearMatchCount > 0 && (
              <div className="dat21-section">
                <h3>Near matches ({out.nearMatchCount.toLocaleString('en-US')})</h3>
                <p className="field-hint">
                  Values unmatched under current rules that match when case and surrounding spaces are ignored. Spaces
                  at the start or end are shown as <code>·</code>.
                </p>
                <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Near matches table">
                  <table className="studio-table">
                    <thead>
                      <tr>
                        <th scope="col">List A</th>
                        <th scope="col">List B</th>
                        <th scope="col">Difference</th>
                      </tr>
                    </thead>
                    <tbody>
                      {out.nearMatches.map((nm, i) => (
                        <tr key={`${i}-${nm.valueA}-${nm.valueB}`}>
                          <td className="mono">{visibleSpaces(nm.valueA)}</td>
                          <td className="mono">{visibleSpaces(nm.valueB)}</td>
                          <td>{REASON_LABELS[nm.reason]}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="dat21-section">
              <h3>SQL IN / VALUES list</h3>
              <div className="dat21-sql-controls">
                <div className="field-group">
                  <label className="field-label" htmlFor={`${ids}-sql-group`}>
                    Group
                  </label>
                  <select
                    id={`${ids}-sql-group`}
                    className="text-input"
                    value={options.sqlGroup}
                    onChange={(e) => {
                      const g = e.target.value as ResultGroup;
                      setActiveGroup(g);
                      editOptions({ sqlGroup: g });
                    }}
                  >
                    {RESULT_GROUPS.map((g) => (
                      <option key={g} value={g}>
                        {RESULT_GROUP_LABELS[g]}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor={`${ids}-sql-dialect`}>
                    Database
                  </label>
                  <select
                    id={`${ids}-sql-dialect`}
                    className="text-input"
                    value={options.sqlDialect}
                    onChange={(e) => editOptions({ sqlDialect: e.target.value as SqlListDialect })}
                  >
                    {SQL_LIST_DIALECTS.map((d) => (
                      <option key={d} value={d}>
                        {SQL_LIST_DIALECT_LABELS[d]}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor={`${ids}-sql-format`}>
                    Output format
                  </label>
                  <select
                    id={`${ids}-sql-format`}
                    className="text-input"
                    value={options.sqlFormat}
                    onChange={(e) => editOptions({ sqlFormat: e.target.value as SqlListFormat })}
                  >
                    <option value="in">IN (...) list</option>
                    <option value="values">VALUES table (UNNEST in BigQuery)</option>
                  </select>
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor={`${ids}-sql-type`}>
                    Value type
                  </label>
                  <select
                    id={`${ids}-sql-type`}
                    className="text-input"
                    value={options.sqlValueType}
                    onChange={(e) => editOptions({ sqlValueType: e.target.value as SqlValueType })}
                  >
                    <option value="auto">Auto ({out.sqlResult.resolvedType})</option>
                    <option value="text">Text (quoted)</option>
                    <option value="number">Number (unquoted)</option>
                  </select>
                </div>
              </div>

              <div className="dat21-options">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={options.sqlDeduplicate}
                    onChange={(e) => editOptions({ sqlDeduplicate: e.target.checked })}
                  />
                  <span>
                    Remove duplicates
                    {out.sqlResult.removedDuplicates > 0
                      ? ` (${out.sqlResult.removedDuplicates.toLocaleString('en-US')} removed)`
                      : ''}
                  </span>
                </label>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    checked={options.sqlSkipNulls}
                    onChange={(e) => editOptions({ sqlSkipNulls: e.target.checked })}
                  />
                  <span>
                    Skip literal NULL values
                    {out.sqlResult.skippedNulls > 0
                      ? ` (${out.sqlResult.skippedNulls.toLocaleString('en-US')} skipped)`
                      : ''}
                  </span>
                </label>
              </div>

              <CodeBlock
                text={out.sqlResult.sql}
                label={`SQL ${options.sqlFormat === 'in' ? 'IN list' : 'VALUES table'} (${SQL_LIST_DIALECT_LABELS[options.sqlDialect]})`}
                copyLabel="Copy SQL list"
                disabled={outputLocked || out.sqlResult.itemCount === 0}
                data-field="sql"
              />
            </div>
          </div>
        )}

        <p className="toast-status" role="status" aria-live="polite">
          {message}
        </p>
      </section>
    </div>
  );
}
