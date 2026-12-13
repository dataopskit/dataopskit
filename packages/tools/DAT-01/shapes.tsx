/** DAT-01 column shapes (#142): completeness, and a histogram or the top values, for each column. */
import { BarChart, colorClass, Histogram, ProportionStrip } from '@dataopskit/charts';
import { displayType, type TypeNode } from '@dataopskit/tool-dat-03/types';
import { cellText, type ImportedTable } from '@dataopskit/tool-dat-03/logic';
import { completeness, formatShapeValue, MAX_SHAPE_COLUMNS, type ColumnHistogram, type ProfileOutput } from './logic.ts';

const WIDTH = 240;
const n = (v: number) => v.toLocaleString('en-US');
/** A top value as a bar label. With the column's type, numbers inside a nested value stay numbers (#146). */
const text = (v: unknown, type: TypeNode) => (v === '' ? 'empty' : cellText(v, type));
const share = (v: number, of: number) => (of ? `${Math.round((v / of) * 1000) / 10}%` : '0%');

const PARTS = ['Present', 'NULL', 'Empty text'];

export function ColumnShapes({
  table,
  output,
  histograms,
}: {
  table: ImportedTable;
  output: ProfileOutput;
  /** null while the histograms are still being computed. */
  histograms: Record<string, ColumnHistogram> | null;
}) {
  const columns = table.columns.slice(0, MAX_SHAPE_COLUMNS);
  const rows = output.rows;
  return (
    <section className="dat01-shapes" aria-labelledby="dat01-shapes-title">
      <h2 id="dat01-shapes-title">Column shapes</h2>
      <ul className="dok-viz-legend dat01-shape-legend" aria-label="Completeness colors">
        {PARTS.map((label, i) => (
          <li key={label}>
            <span className={`dok-viz-swatch ${colorClass(i)}`} aria-hidden="true" />
            {label}
          </li>
        ))}
      </ul>
      <p className="muted-copy dat01-shape-hint">Hover a bar, or focus a chart and use the arrow keys, to read its values.</p>
      {table.columns.length > MAX_SHAPE_COLUMNS ? (
        <p className="muted-copy">
          Shapes for the first {n(MAX_SHAPE_COLUMNS)} of {n(table.columns.length)} columns. The table below covers them all.
        </p>
      ) : null}
      <div className="dat01-shape-grid">
        {columns.map((c, i) => {
          if (!Object.prototype.hasOwnProperty.call(output.columns, c.name)) return null;
          const p = output.columns[c.name]!;
          const parts = completeness(rows, p).filter((s) => s.key !== 'empty' || p.empty > 0);
          const h = histograms && Object.prototype.hasOwnProperty.call(histograms, c.name) ? histograms[c.name]! : null;
          return (
            <article key={i} className="dat01-shape" data-column={c.name}>
              <h3 className="dat01-shape-name">
                <span className="dv-text">{c.name}</span> <span className="mono muted-copy">{displayType(c.type)}</span>
              </h3>
              <ProportionStrip
                title={`Completeness of ${c.name}`}
                className="dat01-complete"
                segments={parts}
                width={WIDTH}
                height={10}
                format={(v) => `${n(v)} ${v === 1 ? 'row' : 'rows'}`}
              />
              <Shape name={c.name} type={c.type} profile={p} histogram={h} pending={histograms === null} rows={rows} />
            </article>
          );
        })}
      </div>
    </section>
  );
}

function Shape({
  name,
  type,
  profile,
  histogram,
  pending,
  rows,
}: {
  name: string;
  type: TypeNode;
  profile: ProfileOutput['columns'][string];
  histogram: ColumnHistogram | null;
  pending: boolean;
  rows: number;
}) {
  if (histogram?.kind === 'bins') {
    return (
      <Histogram
        title={`Distribution of ${name}: ${n(histogram.values)} finite values in ${histogram.bins.length} bins`}
        className="dat01-histogram"
        bins={histogram.bins}
        compact
        width={WIDTH}
        height={48}
        format={(v) => formatShapeValue(v, histogram.unit)}
      />
    );
  }
  if (histogram?.kind === 'constant') {
    return (
      <p className="muted-copy dat01-shape-note">
        Every value is <span className="mono">{formatShapeValue(histogram.value, histogram.unit)}</span>.
      </p>
    );
  }
  const top = profile.top;
  if (top && top.length > 0) {
    return (
      <BarChart
        title={`Top values of ${name}`}
        className="dat01-top"
        orientation="horizontal"
        data={top.map(([value, count], i) => ({ key: String(i), label: text(value, type), value: count }))}
        width={WIDTH}
        height={top.length * 22 + 34}
        format={(v) => `${n(v)} (${share(v, rows)})`}
      />
    );
  }
  if (pending) return <p className="muted-copy dat01-shape-note">Drawing…</p>;
  return null;
}
