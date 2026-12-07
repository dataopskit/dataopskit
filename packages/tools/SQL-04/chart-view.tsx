/** SQL-04 Chart view (#143): the query result as a bar, line or scatter chart, drawn in this browser. */
import { useId, useState } from 'react';
import { BarChart, LineChart, svgFileName, useFrameWidth } from '@dataopskit/charts';
import { autoChart, axisChoices, CHART_TYPES, chartData, chartNote, chartTitle, fitSpec, formatTime, MAX_SERIES, type ChartSpec, type ChartType } from './chart.ts';
import type { QueryOutput } from './logic.ts';


/** Remount it (with a key) for each new result: it starts from that result's suggested chart. */
export function ChartView({ output }: { output: QueryOutput }) {
  const auto = autoChart(output);
  const [spec, setSpec] = useState<ChartSpec | null>(auto.ok ? auto.spec : null);
  const typeId = useId();
  const xId = useId();
  const yId = useId();
  // The chart fills its frame (#163) rather than leaving a void beside a 600px drawing.
  const [frameRef, width] = useFrameWidth();

  if (!auto.ok || !spec) {
    return (
      <p className="muted-copy sql04-chart-none" role="status">
        {auto.ok ? 'This result has no columns that this chart can use.' : auto.reason}
      </p>
    );
  }

  const { schema } = output;
  const name = (i: number) => schema[i]?.[0] ?? `column ${i + 1}`;
  const choices = axisChoices(schema, spec.type);
  const update = (next: ChartSpec) => setSpec(fitSpec(schema, next) ?? spec);
  const data = chartData(output, spec);
  const title = chartTitle(schema, spec);
  const note = chartNote(data, output.rows.length);
  const download = svgFileName(title);
  const yOptions = choices.y.filter((i) => i !== spec.x);

  return (
    <div className="sql04-chart">
      <div className="sql04-chart-controls">
        <div className="field-group">
          <label htmlFor={typeId} className="field-label">
            Chart type
          </label>
          <select id={typeId} className="text-input" value={spec.type} onChange={(e) => update({ ...spec, type: e.target.value as ChartType })}>
            {CHART_TYPES.map((t) => (
              <option key={t.id} value={t.id} disabled={!fitSpec(schema, { ...spec, type: t.id })}>
                {t.label}
              </option>
            ))}
          </select>
        </div>
        <div className="field-group">
          <label htmlFor={xId} className="field-label">
            {spec.type === 'bar' || spec.type === 'hbar' ? 'Categories (X)' : 'X column'}
          </label>
          <select id={xId} className="text-input" value={spec.x} onChange={(e) => update({ ...spec, x: Number(e.target.value) })}>
            {choices.x.map((i) => (
              <option key={i} value={i}>
                {name(i)}
              </option>
            ))}
          </select>
        </div>
        {spec.type === 'line' ? (
          <fieldset className="sql04-chart-series">
            <legend className="field-label">Y columns (up to {MAX_SERIES})</legend>
            {yOptions.map((i) => {
              const checked = spec.y.includes(i);
              return (
                <label key={i} className="checkbox-row checkbox-small">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={(checked && spec.y.length === 1) || (!checked && spec.y.length >= MAX_SERIES)}
                    onChange={() => update({ ...spec, y: checked ? spec.y.filter((j) => j !== i) : [...spec.y, i].sort((a, b) => a - b) })}
                  />
                  {name(i)}
                </label>
              );
            })}
          </fieldset>
        ) : (
          <div className="field-group">
            <label htmlFor={yId} className="field-label">
              Y column
            </label>
            <select id={yId} className="text-input" value={spec.y[0]} onChange={(e) => update({ ...spec, y: [Number(e.target.value)] })}>
              {yOptions.map((i) => (
                <option key={i} value={i}>
                  {name(i)}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>
      {note ? (
        <p className="muted-copy sql04-chart-note" role="status">
          {note}
        </p>
      ) : null}
      {data.kind === 'bar' ? (
        data.data.length ? (
          <BarChart
            key={`${spec.type}:${spec.x}:${spec.y.join()}`}
            title={title}
            grid
            download={download}
            className="sql04-chart-frame"
            data={data.data}
            orientation={spec.type === 'hbar' ? 'horizontal' : 'vertical'}
            frameRef={frameRef}
            width={width}
            height={spec.type === 'hbar' ? Math.max(120, data.data.length * 22 + 48) : 280}
            readout={(bar) => data.readouts[bar.key] ?? bar.label}
          />
        ) : (
          <p className="muted-copy">Every value in {name(spec.y[0]!)} is NULL or not a number, so there are no bars to draw.</p>
        )
      ) : data.series.some((s) => s.points.length) ? (
        <LineChart
          key={`${spec.type}:${spec.x}:${spec.y.join()}`}
          title={title}
          grid
          download={download}
          className="sql04-chart-frame"
          series={data.series}
          mode={spec.type === 'scatter' ? 'scatter' : 'line'}
          frameRef={frameRef}
          width={width}
          formatX={data.time ? (v) => formatTime(v, data.dateOnly) : undefined}
          readout={(s, i) => data.readouts[data.series.findIndex((d) => d.key === s.key)]?.[i] ?? s.label}
        />
      ) : (
        <p className="muted-copy">No row has a number in both {name(spec.x)} and the Y column, so there are no points to draw.</p>
      )}
    </div>
  );
}
