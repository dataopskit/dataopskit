import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { decodeToolHash, encodeToolHash, executeTool, watchSharedLinks, type Diagnostic, type ToolResult } from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import {
  CodeBlock,
  COPY_MESSAGES,
  copyText,
  DiagnosticText,
  FieldError,
  LiveStatus,
  ResultCue,
  SampleBadge,
  StaleNotice,
  useResultCue,
} from '@dataopskit/ui';
import {
  buildCsv,
  DIALECT_LABELS,
  DIALECTS,
  FISCAL_MODE_LABELS,
  FISCAL_MODES,
  isRetailMode,
  MONTH_NAMES,
  RULE_53_LABELS,
  RULE_53_MODES,
  type ColumnGroup,
  type DimDateOptions,
  type DimDateOutput,
  type FiscalMode,
  type FiscalYearLabel,
  type Rule53Mode,
  type SqlDialect,
  type WeekStart,
} from './logic.ts';
import { DEFAULT_OPTIONS, sql24Tool } from './tool.ts';

const COLUMN_GROUP_LABELS: Readonly<Record<ColumnGroup, { label: string; detail: string }>> = {
  dateKey: { label: 'date_key (YYYYMMDD)', detail: 'Integer surrogate key' },
  calendar: { label: 'Calendar year, quarter, month, day', detail: 'Year, Q1–Q4, month name, day of month & year' },
  dayOfWeek: { label: 'Day of week (ISO & US)', detail: 'day_of_week_iso (1=Mon..7=Sun), day_of_week_us (1=Sun..7=Sat), day_name' },
  weekend: { label: 'Weekend flag', detail: 'is_weekend (Sat & Sun)' },
  isoWeek: { label: 'ISO 8601 week', detail: 'iso_week_year, iso_week (Monday start, 4-day rule)' },
  usWeek: { label: 'US week', detail: 'us_week (Sunday start, Jan 1 in week 1)' },
};

const EMPTY_OPTIONS: DimDateOptions = {
  ...DEFAULT_OPTIONS,
  startDate: '',
  endDate: '',
};

function optionsKey(o: DimDateOptions): unknown[] {
  return [
    o.startDate,
    o.endDate,
    o.tableName,
    o.dialect,
    o.columns.dateKey,
    o.columns.calendar,
    o.columns.dayOfWeek,
    o.columns.weekend,
    o.columns.isoWeek,
    o.columns.usWeek,
    o.fiscalMode,
    o.fiscalStartMonth,
    o.fiscalStartDay,
    o.weekStart,
    o.rule53,
    o.fiscalYearLabel,
    o.replaceExisting,
  ];
}

function downloadCsvFile(filename: string, csv: string) {
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function formatCell(val: unknown): string {
  if (val === undefined || val === null) return '—';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  return String(val);
}

const SAMPLE_KEY = optionsKey(DEFAULT_OPTIONS);

export function Sql24ToolUi() {
  const startId = useId();
  const endId = useId();
  const tableId = useId();
  const dialectId = useId();
  const fiscalModeId = useId();
  const fiscalMonthId = useId();
  const fiscalDayId = useId();
  const weekStartId = useId();
  const rule53Id = useId();
  const fyLabelId = useId();
  const startErrId = useId();
  const endErrId = useId();
  const tableErrId = useId();

  const [options, setOptions] = useState<DimDateOptions>(DEFAULT_OPTIONS);
  const [result, setResult] = useState<ToolResult<DimDateOutput> | null>(null);
  const [lastValidOptions, setLastValidOptions] = useState<DimDateOptions | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const [linkError, setLinkError] = useState('');
  const [message, setMessage] = useState('');
  const runSeq = useRef(0);

  const live = useLiveRun(() => {
    if (!options.startDate.trim() && !options.endDate.trim()) {
      runSeq.current++;
      setResult(null);
      setLastValidOptions(null);
      setFieldErrors([]);
      return;
    }
    void runGenerate(options, 'live');
  }, optionsKey(options));

  const retail = isRetailMode(options.fiscalMode);
  const hasFiscal = options.fiscalMode !== 'none';
  const jan1Anchor = options.fiscalStartMonth === 1 && options.fiscalStartDay === 1;
  const stale = Boolean(result?.ok && fieldErrors.length > 0);
  const updating = live.pending;
  const outputLocked = updating || stale;
  const cue = useResultCue({ ready: !!result?.ok && !outputLocked });

  const startErrors = useMemo(() => fieldErrors.filter((d) => d.path === 'startDate'), [fieldErrors]);
  const endErrors = useMemo(() => fieldErrors.filter((d) => d.path === 'endDate'), [fieldErrors]);
  const tableErrors = useMemo(() => fieldErrors.filter((d) => d.path === 'tableName'), [fieldErrors]);
  const otherErrors = useMemo(
    () => fieldErrors.filter((d) => d.path !== 'startDate' && d.path !== 'endDate' && d.path !== 'tableName'),
    [fieldErrors],
  );

  async function runGenerate(next: DimDateOptions, mode: 'manual' | 'live' = 'manual') {
    if (mode === 'manual') live.handled(optionsKey(next));
    const seq = ++runSeq.current;
    const res = await executeTool(sql24Tool, {}, next);
    if (seq !== runSeq.current) return;
    if (res.ok) {
      setResult(res);
      setLastValidOptions(next);
      setFieldErrors([]);
      setLinkError('');
      if (mode === 'manual') {
        setMessage(`Generated ${res.output.totalDays.toLocaleString('en-US')} days (${DIALECT_LABELS[res.output.dialect]}).`);
      }
      return;
    }
    if (mode === 'live' && result?.ok) {
      setFieldErrors(res.diagnostics);
      return;
    }
    setResult(res);
    setFieldErrors([]);
    // Not on a live run: it would wipe "Link copied" when the copy comes right after an edit.
    if (mode === 'manual') setMessage('');
  }

  function restoreLink(hash: string, onValid?: () => void): boolean {
    const decoded = decodeToolHash(sql24Tool, hash);
    if (!decoded.ok) {
      live.pause();
      setLinkError(`${decoded.message} Nothing was loaded from it, and nothing ran.`);
      return true;
    }
    setLinkError('');
    if (!decoded.options) return false;
    live.pause();
    onValid?.();
    setOptions(decoded.options);
    setFieldErrors([]);
    setMessage('Loaded settings from a shared link. Select Generate calendar to run it.');
    return true;
  }

  useEffect(() => {
    if (!restoreLink(window.location.hash)) {
      void runGenerate(DEFAULT_OPTIONS, 'manual');
    }
    return watchSharedLinks((hash) => {
      restoreLink(hash, () => {
        setResult(null);
        setLastValidOptions(null);
      });
    });
  }, []);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    cue.arm(runGenerate(options, 'manual'));
  }

  function handleSample() {
    setOptions(DEFAULT_OPTIONS);
    setLinkError('');
    cue.arm(runGenerate(DEFAULT_OPTIONS, 'manual'));
  }

  function handleClear() {
    runSeq.current++;
    live.handled(optionsKey(EMPTY_OPTIONS));
    setOptions(EMPTY_OPTIONS);
    setResult(null);
    setLastValidOptions(null);
    setFieldErrors([]);
    setLinkError('');
    setMessage('');
  }

  async function handleCopyLink() {
    const encoded = encodeToolHash(sql24Tool, { options });
    if (!encoded.ok) {
      setMessage(encoded.message);
      return;
    }
    const url = `${window.location.origin}${window.location.pathname}${encoded.hash}`;
    const outcome = await copyText(url);
    setMessage(outcome === 'copied' ? 'Link copied.' : COPY_MESSAGES[outcome]);
  }

  function handleDownloadCsv() {
    if (!result?.ok || !lastValidOptions || outputLocked) return;
    const csv = buildCsv(lastValidOptions);
    const safeName = (lastValidOptions.tableName.trim() || 'dim_date').replace(/[^A-Za-z0-9_.-]+/g, '_');
    downloadCsvFile(`${safeName}_${result.output.startDate}_to_${result.output.endDate}.csv`, csv);
    setMessage(`Downloaded CSV (${result.output.totalDays.toLocaleString('en-US')} rows).`);
  }

  /** An edit clears an older message and keeps the result until the live run replaces it (#6). */
  function edit(change: (prev: DimDateOptions) => DimDateOptions) {
    setOptions(change);
    setMessage('');
  }

  function toggleColumn(group: ColumnGroup, checked: boolean) {
    edit((prev) => ({ ...prev, columns: { ...prev.columns, [group]: checked } }));
  }

  const out = result?.ok ? result.output : null;
  const warningNotes = result?.ok ? result.diagnostics.filter((d) => d.level === 'warning') : [];
  const infoNotes = result?.ok ? result.diagnostics.filter((d) => d.level === 'info') : [];
  const manualErrors = result && !result.ok ? result.diagnostics : [];

  return (
    <div className="sql24 tool-stack">
      <form className="tool-panel" onSubmit={handleSubmit} noValidate>
        <div className="label-row">
          <h2 className="panel-title">Calendar settings</h2>
          <SampleBadge show={optionsKey(options).every((v, i) => v === SAMPLE_KEY[i])}>Sample settings</SampleBadge>
        </div>

        <div className="sql24-grid">
          <div className="field-group">
            <label className="field-label" htmlFor={startId}>
              Start date
            </label>
            <input
              id={startId}
              className="text-input mono"
              type="text"
              inputMode="numeric"
              value={options.startDate}
              placeholder="2023-01-01"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={startErrors.length > 0 || undefined}
              aria-describedby={startErrors.length > 0 ? startErrId : undefined}
              onChange={(e) => edit((prev) => ({ ...prev, startDate: e.target.value }))}
            />
            <p className="field-hint">YYYY-MM-DD (1900–2199)</p>
            <FieldError id={startErrId} problems={startErrors} />
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor={endId}>
              End date
            </label>
            <input
              id={endId}
              className="text-input mono"
              type="text"
              inputMode="numeric"
              value={options.endDate}
              placeholder="2029-12-31"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={endErrors.length > 0 || undefined}
              aria-describedby={endErrors.length > 0 ? endErrId : undefined}
              onChange={(e) => edit((prev) => ({ ...prev, endDate: e.target.value }))}
            />
            <p className="field-hint">Up to 36,600 days (~100 years)</p>
            <FieldError id={endErrId} problems={endErrors} />
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor={dialectId}>
              SQL dialect
            </label>
            <select
              id={dialectId}
              className="text-input"
              value={options.dialect}
              onChange={(e) => edit((prev) => ({ ...prev, dialect: e.target.value as SqlDialect }))}
            >
              {DIALECTS.map((d) => (
                <option key={d} value={d}>
                  {DIALECT_LABELS[d]}
                </option>
              ))}
            </select>
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor={tableId}>
              Table name
            </label>
            <input
              id={tableId}
              className="text-input mono"
              type="text"
              value={options.tableName}
              placeholder="dim_date"
              autoComplete="off"
              spellCheck={false}
              aria-invalid={tableErrors.length > 0 || undefined}
              aria-describedby={tableErrors.length > 0 ? tableErrId : undefined}
              onChange={(e) => edit((prev) => ({ ...prev, tableName: e.target.value }))}
            />
            <p className="field-hint">Optional schema prefix, e.g. analytics.dim_date. Components are quoted for the chosen SQL dialect.</p>
            <FieldError id={tableErrId} problems={tableErrors} />
          </div>
        </div>

        <div className="field-group">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={options.replaceExisting}
              onChange={(e) => edit((prev) => ({ ...prev, replaceExisting: e.target.checked }))}
            />
            <span>Replace existing table in generated SQL (destructive)</span>
          </label>
          {options.replaceExisting ? (
            <p className="diagnostic diagnostic-warning">
              Warning: generated SQL will drop or replace any existing table with this name and discard its current data.
            </p>
          ) : (
            <p className="field-hint">
              By default, generated SQL uses CREATE TABLE (fails if the table exists) and guards INSERT so existing rows are not overwritten.
            </p>
          )}
        </div>

        <fieldset className="sql24-fieldset">
          <legend className="field-label">Fiscal calendar</legend>
          <div className="sql24-grid">
            <div className="field-group">
              <label className="field-label" htmlFor={fiscalModeId}>
                Fiscal pattern
              </label>
              <select
                id={fiscalModeId}
                className="text-input"
                value={options.fiscalMode}
                onChange={(e) => edit((prev) => ({ ...prev, fiscalMode: e.target.value as FiscalMode }))}
              >
                {FISCAL_MODES.map((m) => (
                  <option key={m} value={m}>
                    {FISCAL_MODE_LABELS[m]}
                  </option>
                ))}
              </select>
            </div>

            {hasFiscal && (
              <>
                <div className="field-group">
                  <label className="field-label" htmlFor={fiscalMonthId}>
                    Fiscal start month
                  </label>
                  <select
                    id={fiscalMonthId}
                    className="text-input"
                    value={options.fiscalStartMonth}
                    onChange={(e) => edit((prev) => ({ ...prev, fiscalStartMonth: Number(e.target.value) }))}
                  >
                    {MONTH_NAMES.map((name, i) => (
                      <option key={name} value={i + 1}>
                        {i + 1} — {name}
                      </option>
                    ))}
                  </select>
                  <p className="field-hint">NRF retail years start in February (2)</p>
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor={fiscalDayId}>
                    Fiscal start day
                  </label>
                  <select
                    id={fiscalDayId}
                    className="text-input"
                    value={options.fiscalStartDay}
                    onChange={(e) => edit((prev) => ({ ...prev, fiscalStartDay: Number(e.target.value) }))}
                  >
                    {Array.from({ length: 28 }, (_, i) => i + 1).map((day) => (
                      <option key={day} value={day}>
                        {day}
                      </option>
                    ))}
                  </select>
                  <p className="field-hint">Use 6 for April 6 (UK tax year) or 1 for month start</p>
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor={fyLabelId}>
                    Fiscal year label
                  </label>
                  <select
                    id={fyLabelId}
                    className="text-input"
                    value={options.fiscalYearLabel}
                    disabled={jan1Anchor}
                    onChange={(e) => edit((prev) => ({ ...prev, fiscalYearLabel: e.target.value as FiscalYearLabel }))}
                  >
                    <option value="start-year">Nominal start year (NRF: Feb 2026 – Jan 2027 → FY2026)</option>
                    <option value="end-year">Nominal end year (Feb 2026 – Jan 2027 → FY2027)</option>
                  </select>
                  <p className="field-hint">
                    {jan1Anchor
                      ? retail
                        ? 'A Jan 1 anchor starts and ends in the same nominal calendar year, so both conventions use the anchor year (e.g. 2024-12-29 to 2026-01-03 is FY2025) to prevent duplicate FY numbers across ±3-day week snaps.'
                        : 'A Jan 1 calendar fiscal year starts and ends in the same calendar year, so FY matches the calendar year.'
                      : 'Based on the nominal fiscal start/end anchor (ignoring ±3-day retail week snaps across New Year so every fiscal year keeps a unique number).'}
                  </p>
                </div>
              </>
            )}

            {retail && (
              <>
                <div className="field-group">
                  <label className="field-label" htmlFor={weekStartId}>
                    Fiscal week starts on
                  </label>
                  <select
                    id={weekStartId}
                    className="text-input"
                    value={options.weekStart}
                    onChange={(e) => edit((prev) => ({ ...prev, weekStart: Number(e.target.value) as WeekStart }))}
                  >
                    <option value={0}>Sunday (Sun–Sat, NRF standard)</option>
                    <option value={1}>Monday (Mon–Sun)</option>
                  </select>
                </div>

                <div className="field-group">
                  <label className="field-label" htmlFor={rule53Id}>
                    53-week year rule
                  </label>
                  <select
                    id={rule53Id}
                    className="text-input"
                    value={options.rule53}
                    onChange={(e) => edit((prev) => ({ ...prev, rule53: e.target.value as Rule53Mode }))}
                  >
                    {RULE_53_MODES.map((r) => (
                      <option key={r} value={r}>
                        {RULE_53_LABELS[r]}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}
          </div>
        </fieldset>

        <fieldset className="sql24-fieldset">
          <legend className="field-label">Columns to include (full_date is always included)</legend>
          <div className="sql24-checks">
            {(Object.keys(COLUMN_GROUP_LABELS) as ColumnGroup[]).map((group) => (
              <label key={group} className="checkbox-row sql24-check">
                <input
                  type="checkbox"
                  checked={options.columns[group]}
                  onChange={(e) => toggleColumn(group, e.target.checked)}
                />
                <span>
                  <strong>{COLUMN_GROUP_LABELS[group].label}</strong>
                  <span className="sql24-check-detail"> — {COLUMN_GROUP_LABELS[group].detail}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {otherErrors.length > 0 && <FieldError id={`${startErrId}-other`} problems={otherErrors} />}

        <div className="button-row">
          <button className="btn btn-primary" type="submit">
            Generate calendar
          </button>
          <button className="btn" type="button" onClick={handleSample}>
            Try a sample
          </button>
          <button className="btn" type="button" onClick={handleClear}>
            Clear
          </button>
        </div>

        <ResultCue cue={cue} />
        <div className="share-box">
          <div className="button-row">
            <button className="btn btn-subtle" type="button" onClick={() => void handleCopyLink()}>
              Copy share link
            </button>
          </div>
          <p className="field-hint">
            All inputs are calendar settings, so the link carries the full setup in the URL fragment (never sent to a server). Opening a link fills the form without running.
          </p>
        </div>
      </form>

      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="Generated calendar result"
        data-live={updating ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={updating} stale={stale} />
        </div>

        {linkError && (
          <div className="diagnostic-list" role="alert">
            <p className="diagnostic diagnostic-error">
              <DiagnosticText code="INVALID_HASH" message={linkError} />
            </p>
          </div>
        )}

        {manualErrors.length > 0 && (
          <div className="diagnostic-list" role="alert">
            {manualErrors.map((d) => (
              <p key={`${d.code}-${d.path ?? ''}`} className="diagnostic diagnostic-error">
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}

        {!out && manualErrors.length === 0 && !linkError && (
          <p className="muted-copy">
            Choose a date range and fiscal calendar settings, then select Generate calendar or Try a sample.
          </p>
        )}

        {out && (
          <div className="result-content">
            <StaleNotice stale={stale} />

            <dl className="kpi-grid">
              <div className="kpi-card">
                <dt className="kpi-label">Days in range</dt>
                <dd className="kpi-value mono" data-field="totalDays">
                  {out.totalDays.toLocaleString('en-US')}
                </dd>
                <dd className="kpi-sub">
                  {out.startDate} to {out.endDate}
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">Columns</dt>
                <dd className="kpi-value mono" data-field="columnCount">
                  {out.columns.length}
                </dd>
                <dd className="kpi-sub">
                  {out.leapDaysInRange === 0
                    ? 'No leap day in range'
                    : `${out.leapDaysInRange} leap ${out.leapDaysInRange === 1 ? 'day' : 'days'} (Feb 29)`}
                </dd>
              </div>
              <div className="kpi-card">
                <dt className="kpi-label">53-week fiscal years</dt>
                <dd className="kpi-value mono" data-field="fiftyThreeWeekYears">
                  {out.fiscalYears.length === 0
                    ? 'Off'
                    : out.fiftyThreeWeekYears.length === 0
                      ? 'None'
                      : out.fiftyThreeWeekYears.map((y) => `FY${y}`).join(', ')}
                </dd>
                <dd className="kpi-sub">
                  {out.fiscalYears.length === 0
                    ? 'Calendar year only'
                    : `${out.fiscalYears.length} fiscal ${out.fiscalYears.length === 1 ? 'year' : 'years'} covered`}
                </dd>
              </div>
            </dl>

            {warningNotes.map((w) => (
              <p key={w.code} className="diagnostic diagnostic-warning">
                <DiagnosticText code={w.code} message={w.message} level={w.level} />
              </p>
            ))}

            {infoNotes.map((n) => (
              <p key={n.code} className="result-note">
                {n.message}
              </p>
            ))}

            <div className="button-row">
              <button className="btn" type="button" disabled={outputLocked} onClick={handleDownloadCsv}>
                Download CSV ({out.totalDays.toLocaleString('en-US')} rows)
              </button>
            </div>

            {out.fiscalYears.length > 0 && (
              <div className="sql24-section">
                <h3>Fiscal year summary</h3>
                <div className="studio-table-wrap table-scroll-edges" tabIndex={0} role="region" aria-label="Fiscal year summary table">
                  <table className="studio-table">
                    <thead>
                      <tr>
                        <th scope="col">Fiscal year</th>
                        <th scope="col">Start</th>
                        <th scope="col">End</th>
                        <th scope="col">Days</th>
                        <th scope="col">Weeks</th>
                        <th scope="col">Notes</th>
                      </tr>
                    </thead>
                    <tbody>
                      {out.fiscalYears.map((fy) => (
                        <tr key={fy.fiscalYear} data-fiscal-year={fy.fiscalYear} data-53-week={fy.is53WeekYear ? 'true' : 'false'}>
                          <th scope="row" className="mono">
                            FY{fy.fiscalYear}
                          </th>
                          <td className="mono">{fy.startDate}</td>
                          <td className="mono">{fy.endDate}</td>
                          <td className="mono">{fy.days}</td>
                          <td className="mono">{fy.weeks}</td>
                          <td>
                            {fy.is53WeekYear ? (
                              <span className="sql24-badge-53">53-week year (+1 week in P12)</span>
                            ) : fy.periodWeeks ? (
                              '52-week retail year'
                            ) : (
                              'Calendar-month fiscal year'
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="sql24-section">
              <h3>
                Calendar preview (first {out.previewRows.length} of {out.totalDays.toLocaleString('en-US')} days)
              </h3>
              <div className="studio-table-wrap table-scroll-edges" tabIndex={0} role="region" aria-label="Calendar preview table">
                <table className="studio-table">
                  <thead>
                    <tr>
                      {out.columns.map((c) => (
                        <th key={c.name} scope="col" className="mono" title={c.description}>
                          {c.name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {out.previewRows.map((row) => (
                      <tr key={row.full_date}>
                        {out.columns.map((c) => (
                          <td key={c.name} className={c.type === 'string' ? undefined : 'mono'}>
                            {formatCell(row[c.name])}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="sql24-section">
              <h3>{DIALECT_LABELS[out.dialect]} DDL and generation SQL</h3>
              <CodeBlock
                text={out.sql}
                label={`${DIALECT_LABELS[out.dialect]} dim_date SQL`}
                copyLabel="Copy SQL"
                disabled={outputLocked}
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
