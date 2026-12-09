import { useEffect, useRef, useState, type ReactNode } from 'react';
import * as Plot from '@observablehq/plot';
import { executeTool, type ToolResult } from '@dataopskit/core';
import { BarChart, formatNumber, useFrameWidth } from '@dataopskit/charts';
import { estimateIdleCost, MAX_BYTES, parseCreditRate, warehouseCredits, type Report } from './logic.ts';
import { snf01Tool } from './tool.ts';
import query from './generator.sql?raw';
import { CodeBlock } from '@dataopskit/ui';

function Table({
  title,
  headers,
  rows,
}: {
  title: string;
  headers: string[];
  rows: ReactNode[][];
}) {
  const [page, setPage] = useState(0);
  const size = 25;
  const pages = Math.ceil(rows.length / size);
  return (
    <section>
      <h3>{title}</h3>
      <div className="metering-table">
        <table>
          <thead>
            <tr>
              {headers.map((h) => (
                <th key={h} scope="col">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.slice(page * size, (page + 1) * size).map((row, i) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {pages > 1 && (
        <nav aria-label={title + ' pages'} className="button-row snf-pager">
          <button
            type="button"
            className="btn btn-subtle"
            disabled={!page}
            onClick={() => setPage(page - 1)}
          >
            Previous
          </button>{' '}
          <span>
            {page + 1} of {pages}
          </span>{' '}
          <button
            type="button"
            className="btn btn-subtle"
            disabled={page + 1 >= pages}
            onClick={() => setPage(page + 1)}
          >
            Next
          </button>
        </nav>
      )}
    </section>
  );
}

/** Room one date tick label ("2026-11-01" at 11px) needs, in px. */
const DATE_TICK_ROOM = 68;

interface DailyPoint {
  day: string;
  value: number;
  idleText: string;
  complete: boolean;
  coverageLabel: string;
}

function DailyTrendChart({ days }: { days: Report['days'] }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [measureRef, width] = useFrameWidth(680);

  const points: DailyPoint[] = [];
  let unavailableDays = 0;
  let overflowDays = 0;

  for (const d of days) {
    if (d.summary.idle === null) {
      unavailableDays++;
      continue;
    }
    const numeric = Number(d.summary.idle);
    if (!Number.isFinite(numeric)) {
      overflowDays++;
      continue;
    }
    points.push({
      day: d.day,
      value: numeric,
      idleText: d.summary.idle,
      complete: d.summary.eligible === d.summary.observed,
      coverageLabel: `${d.summary.eligible} of ${d.summary.observed} hours`,
    });
  }

  const hasComplete = points.some((p) => p.complete);
  const hasPartial = points.some((p) => !p.complete);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    if (points.length === 0) {
      container.replaceChildren();
      return;
    }

    // Dates stay level, like the warehouse chart's labels, and every second (third, ...) one is
    // dropped when they don't fit, so none crowd each other or the "UTC date" label (#163).
    const marginLeft = 56;
    const marginRight = 16;
    const band = (width - marginLeft - marginRight) / points.length;
    const tickStep = Math.max(1, Math.ceil(DATE_TICK_ROOM / band));
    const tickDays = points
      // Counted back from the last day, so the newest date always has a label and none crowd it.
      .filter((_, idx) => (points.length - 1 - idx) % tickStep === 0)
      .map((p) => p.day);

    const chart = Plot.plot({
      width,
      height: 240,
      marginTop: 18,
      marginRight,
      marginBottom: 42,
      marginLeft,
      className: 'snf-plot',
      ariaLabel: 'Daily idle credits trend (UTC)',
      x: {
        label: 'UTC date',
        type: 'band',
        domain: points.map((p) => p.day),
        ticks: tickDays,
      },
      y: {
        label: 'Idle credits',
        grid: true,
        nice: true,
      },
      marks: [
        Plot.ruleY([0]),
        Plot.barY(points, {
          x: 'day',
          y: 'value',
          fill: (d: DailyPoint) =>
            d.complete ? 'var(--snf-bar-complete)' : 'var(--snf-bar-partial)',
          title: (d: DailyPoint) =>
            `${d.day} (UTC): ${d.idleText} idle credits (${d.coverageLabel})`,
        }),
      ],
    });

    // Strip any inline <style> elements or style attributes emitted by Plot
    // before attaching to the live DOM so strict `style-src 'self'` CSP has
    // zero violations. Equivalent chart rules live in the external stylesheet.
    for (const styleEl of chart.querySelectorAll('style')) {
      styleEl.remove();
    }
    chart.removeAttribute('style');
    for (const styled of chart.querySelectorAll('[style]')) {
      styled.removeAttribute('style');
    }
    // Plot names each mark group ("bar", "y-axis tick"), but a <g> without a role may not carry
    // aria-label (axe aria-prohibited-attr). The <svg> keeps its label, and each bar its <title>.
    for (const group of chart.querySelectorAll('g[aria-label]:not([role])')) {
      group.removeAttribute('aria-label');
    }

    container.replaceChildren(chart);
    return () => {
      container.replaceChildren();
    };
  }, [days, width]);

  return (
    <section aria-label="Daily idle-credits chart">
      <h3>Daily idle-credits trend (UTC)</h3>
      {points.length === 0 ? (
        <p className="muted-copy">
          No eligible daily idle-credit totals to chart.
        </p>
      ) : (
        <>
          <div className="snf-chart-legend" role="group" aria-label="Chart coverage legend">
            {hasComplete && (
              <span className="snf-legend-item">
                <span
                  className="snf-legend-swatch snf-legend-complete"
                  aria-hidden="true"
                />
                Complete coverage
              </span>
            )}
            {hasPartial && (
              <span className="snf-legend-item">
                <span
                  className="snf-legend-swatch snf-legend-partial"
                  aria-hidden="true"
                />
                Partial coverage
              </span>
            )}
          </div>
          <div
            ref={(el) => {
              containerRef.current = el;
              measureRef(el);
            }}
            className="snf-chart-frame"
          />
          {(unavailableDays > 0 || overflowDays > 0) && (
            <p className="field-hint">
              {unavailableDays > 0 &&
                `${unavailableDays} UTC ${unavailableDays === 1 ? 'day has' : 'days have'} no eligible hours and ${unavailableDays === 1 ? 'is' : 'are'} omitted rather than plotted as zero. `}
              {overflowDays > 0 &&
                `${overflowDays} UTC ${overflowDays === 1 ? 'day exceeds' : 'days exceed'} chart numeric range; see exact values in the table below.`}
            </p>
          )}
        </>
      )}
    </section>
  );
}

const coverage = (s: Report['total']) => s.eligible + ' of ' + s.observed;

/**
 * Top warehouses by credits, split into active (query-attributed) and idle (#140), so the biggest
 * idle target stands out. Complete hours only, like the idle totals.
 */
function WarehouseCreditsChart({ data, idleCost }: { data: Report; idleCost: ((idle: string | null) => string) | null }) {
  const [frameRef, width] = useFrameWidth(440);
  const { rows, omitted } = warehouseCredits(data, 10);
  if (!rows.length) return null;
  const worst = rows.reduce((m, r) => (r.idle > m.idle ? r : m), rows[0]!);
  return (
    <section aria-label="Active and idle credits by warehouse" className="snf-credits" data-field="warehouseCredits">
      <h3>Active and idle credits by warehouse</h3>
      <BarChart
        title={`Active and idle credits, top ${rows.length} warehouses by total`}
        desc="Each bar is one warehouse's compute credits in hours with both compute and attribution: active is attributed to queries, idle is not."
        orientation="horizontal"
        grid
        frameRef={frameRef}
        width={width}
        height={rows.length * 30 + 34}
        data={rows.map((r) => ({
          key: r.id,
          label: r.name,
          parts: [
            { key: 'active', value: r.active },
            { key: 'idle', value: r.idle },
          ],
        }))}
        partLabels={['Active (query)', 'Idle (no query)']}
        format={(v) => `${formatNumber(v)} credits`}
        download="warehouse-credits"
      />
      <p className="field-hint" data-field="biggestIdle">
        {worst.idle > 0 ? (
          <>
            Most idle: <strong>{worst.name}</strong>, {formatNumber(worst.idle)} of {formatNumber(worst.total)} credits idle
            {idleCost ? ` (${idleCost(data.warehouses.find((w) => w.id === worst.id)?.summary.idle ?? null)})` : ''}.
          </>
        ) : (
          'No idle credits in these warehouses.'
        )}
        {omitted > 0 ? ` ${omitted} more ${omitted === 1 ? 'warehouse is' : 'warehouses are'} in the table.` : ''}
      </p>
    </section>
  );
}

function Results({ data }: { data: Report }) {
  const { total } = data;
  const [rateText, setRateText] = useState('');
  const rate = parseCreditRate(rateText);
  const idleCost = (idle: string | null) => {
    const estimate = rate === null ? null : estimateIdleCost(idle, rate);
    return estimate === null ? 'Unavailable' : '$' + estimate;
  };
  return (
    <section aria-label="Report" className="result-content">
      <div className="kpi-grid">
        <div className="kpi-card kpi-card-primary">
          <h2 className="kpi-label">
            {total.eligible < total.observed && total.eligible > 0
              ? 'Partial idle credits'
              : 'Idle credits'}
            <span className="visually-hidden">: </span>
            <span className="kpi-value">{total.idle ?? 'Unavailable'}</span>
          </h2>
        </div>
        <div className="kpi-card">
          <p className="kpi-label">Coverage</p>
          <p className="kpi-value">
            {total.eligible} <span className="kpi-sub">of {total.observed}</span>
          </p>
          <p className="kpi-sub">Coverage: {coverage(total)} warehouse-hours.</p>
        </div>
        <div className="kpi-card">
          <p className="kpi-label">Idle share of compute</p>
          <p className="kpi-value">{total.idleShare ?? 'Unavailable'}</p>
        </div>
      </div>
      <div>
        <label className="field-label" htmlFor="snf-credit-rate">Your price per credit (USD, optional)</label>
        <input
          className="text-input"
          id="snf-credit-rate"
          inputMode="decimal"
          maxLength={77}
          value={rateText}
          onChange={(event) => setRateText(event.target.value)}
          aria-describedby="snf-credit-rate-hint"
        />
        <p id="snf-credit-rate-hint" className="field-hint">
          Enter your own rate. Idle share and cost use hours with both compute and attribution.
        </p>
        {rateText.trim() && rate === null && (
          <p className="diagnostic diagnostic-error" role="alert">
            Enter a non-negative decimal rate, for example 2.50.
          </p>
        )}
        {rate !== null && <p><strong>Estimated idle cost:</strong> {idleCost(total.idle)}</p>}
      </div>
      <DailyTrendChart days={data.days} />
      <WarehouseCreditsChart data={data} idleCost={rate === null ? null : idleCost} />
      <Table
        title="By warehouse"
        headers={[
          'Warehouse', 'ID', 'Idle credits', 'Idle share', 'Coverage',
          ...(rate === null ? [] : ['Estimated idle cost']),
        ]}
        rows={data.warehouses.map((w) => [
          w.name,
          w.id,
          w.summary.idle ?? 'Unavailable',
          w.summary.idleShare ?? 'Unavailable',
          coverage(w.summary),
          ...(rate === null ? [] : [idleCost(w.summary.idle)]),
        ])}
      />
      <Table
        title="Daily trend (UTC)"
        headers={['Date', 'Idle credits', 'Coverage']}
        rows={data.days.map((d) => [
          d.day,
          d.summary.idle ?? 'Unavailable',
          coverage(d.summary),
        ])}
      />
      <Table
        title="Hourly detail"
        headers={[
          'UTC start',
          'Warehouse ID',
          'Compute',
          'Query-attributed',
          'Idle',
        ]}
        rows={data.rows.map((r) => [
          r.start,
          r.warehouse,
          r.compute ?? 'Unavailable',
          r.attributed ?? 'Unavailable',
          r.idle ?? 'Unavailable',
        ])}
      />
    </section>
  );
}

/** `initialFile` opens on mount: the home page's drop zone hands over a metering export (issue #62). */
export function Snf01ToolUi({ initialFile }: { initialFile?: File }) {
  const [text, setText] = useState('');
  const [result, setResult] = useState<ToolResult<Report> | null>(null);
  const [filename, setFilename] = useState('');
  const [reading, setReading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const version = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);

  // Prevent a missed file drop outside the drop zone from replacing the tab.
  useEffect(() => {
    const prevent = (e: DragEvent) => {
      e.preventDefault();
    };
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
    };
  }, []);

  function reset() {
    version.current++;
    setResult(null);
    setFilename('');
    setReading(false);
  }

  async function run(csv: string, token: number) {
    const next = await executeTool(snf01Tool, csv, {});
    if (version.current === token) setResult(next);
  }

  async function copyGeneratorSql() {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(query);
      setCopyStatus('Copied generator SQL to clipboard.');
    } catch {
      setCopyStatus(
        'Clipboard access was blocked. Expand "Snowflake export query" below to copy manually.',
      );
    }
  }

  async function open(file?: File) {
    if (!file) return;
    reset();
    setText('');
    setFilename(file.name);
    const token = version.current;
    try {
      if (file.size > MAX_BYTES)
        throw new Error('Choose a file of 16 MiB or less.');
      setReading(true);
      const csv = await file.text();
      if (version.current !== token) return;
      await run(csv, token);
    } catch (err) {
      if (version.current === token)
        setResult({
          ok: false,
          diagnostics: [
            {
              level: 'error',
              code: 'FILE_ERROR',
              message:
                err instanceof Error ? err.message : 'Could not read the file.',
            },
          ],
        });
    } finally {
      if (version.current === token) setReading(false);
    }
  }

  useEffect(() => {
    if (initialFile) void open(initialFile);
    // Runs once, on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="tool-panel snf01">
      <section className="snf-query-box">
        <div className="snf-query-header">
          <details className="snf-query-details">
            <summary>Snowflake export query</summary>
            <CodeBlock label="Snowflake export query" copyLabel="Copy Snowflake export query" text={query} />
          </details>
          <button
            type="button"
            className="btn"
            onClick={() => void copyGeneratorSql()}
          >
            Copy generator SQL
          </button>
        </div>
        {copyStatus && (
          <p className="toast-status" role="status">
            {copyStatus}
          </p>
        )}
      </section>
      <section
        className={dragging ? 'snf-dropzone snf-dropzone-active' : 'snf-dropzone'}
        onDragEnter={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragOver={(e) => {
          e.preventDefault();
          if (!dragging) setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragging(false);
          }
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void open(e.dataTransfer.files[0]);
        }}
      >
        <h2>Import metering history</h2>
        <p><strong>Drop a CSV file here</strong> or choose one from your device.</p>
        <div className="button-row">
          <button type="button" className="btn btn-primary" onClick={() => fileInput.current?.click()}>
            Choose a file
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              reset();
              setText(snf01Tool.sample.input);
              void run(snf01Tool.sample.input, version.current);
            }}
          >
            Try a sample
          </button>
        </div>
        <input
          ref={fileInput}
          type="file"
          accept=".csv,text/csv"
          hidden
          onChange={(e) => {
            void open(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <p role="status">{reading ? 'Reading file…' : filename}</p>
        <label htmlFor="metering-csv">Paste CSV</label>
        <textarea
          className="text-input mono"
          id="metering-csv"
          rows={5}
          value={text}
          onChange={(e) => {
            reset();
            setText(e.target.value);
          }}
        />
        <div className="button-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={!text}
            onClick={() => {
              reset();
              void run(text, version.current);
            }}
          >
            Analyze CSV
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              reset();
              setText('');
            }}
          >
            Clear
          </button>
        </div>
      </section>
      {result && result.diagnostics.length > 0 && (
        <div className="diagnostic-list">
          {result.diagnostics.map((d) => (
            <p
              key={d.code}
              className={`diagnostic diagnostic-${d.level}`}
              role={d.level === 'error' ? 'alert' : 'status'}
            >
              {d.message}
            </p>
          ))}
        </div>
      )}
      {result?.ok && <Results key={version.current} data={result.output} />}
    </div>
  );
}
