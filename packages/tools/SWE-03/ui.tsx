import { useId, useState } from 'react';
import { CodeBlock } from '@dataopskit/ui';
import { swe03Tool as tool } from './tool.ts';
import { run, type Options } from './logic.ts';
export function Swe03ToolUi() {
  const id = useId();
  const [input, setInput] = useState(tool.sample.input);
  const [options, setOptions] = useState(tool.sample.options);
  const [result, setResult] = useState<ReturnType<typeof run> | null>(null);
  const out = result?.ok ? result.output : null;
  function compare() {
    setResult(run(input, options));
  }
  return (
    <div className="swe03 tool-stack">
      <form
        className="tool-panel"
        onSubmit={(e) => {
          e.preventDefault();
          compare();
        }}
      >
        <div className="field-group">
          <label className="field-label" htmlFor={id}>
            Compare as
          </label>
          <select
            id={id}
            className="text-input"
            value={options.format}
            onChange={(e) => {
              setOptions({ format: e.target.value as Options['format'] });
              setResult(null);
            }}
          >
            <option value="text">Text lines</option>
            <option value="json">JSON</option>
            <option value="yaml">YAML</option>
          </select>
          <p className="field-hint">
            {options.format === 'text'
              ? 'Whitespace matters. Line endings are normalized.'
              : 'Key order is ignored. Lists are compared by position.'}
          </p>
        </div>
        <div className="fields">
          {(['before', 'after'] as const).map((k) => (
            <div className="field-group" key={k}>
              <label htmlFor={id + k} className="field-label">
                {k === 'before' ? 'Before' : 'After'}
              </label>
              <textarea
                className="text-input mono"
                spellCheck={false}
                autoComplete="off"
                id={id + k}
                rows={10}
                value={input[k]}
                onChange={(e) => {
                  setInput({ ...input, [k]: e.target.value });
                  setResult(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    compare();
                  }
                }}
              />
            </div>
          ))}
        </div>
        <div className="button-row">
          <button className="btn btn-primary" type="submit">
            Compare
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setInput(tool.sample.input);
              setOptions(tool.sample.options);
              setResult(run(tool.sample.input, tool.sample.options));
            }}
          >
            Try a sample
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setInput({ before: '', after: '' });
              setResult(null);
            }}
          >
            Clear
          </button>
        </div>
      </form>
      <section className="tool-panel result-panel" aria-label="Comparison result">
        <h2 className="panel-title">Local result</h2>
        {!result && <p className="muted-copy">Compare both versions to see what changed.</p>}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d) => (
              <p key={d.code} className="diagnostic diagnostic-error">
                <strong>{d.code}</strong> {d.message}
              </p>
            ))}
          </div>
        )}
        {out && (
          <>
            <dl className="kpi-grid">
              {['Total', 'Added', 'Removed', 'Changed', 'Type changed'].map((k) => (
                <div className="kpi-card" key={k}>
                  <dt className="kpi-label">{k === 'Total' ? 'Total changes' : k}</dt>
                  <dd className="kpi-value">
                    {k === 'Total' ? out.total : out.changes.filter((c) => c.kind === k).length}
                  </dd>
                </div>
              ))}
            </dl>
            {out.clipped && (
              <p className="result-note">
                Partial preview. The breakdown covers displayed changes only. Long paths or values may be
                shortened.
              </p>
            )}
            <CodeBlock data-field="diff" label="Differences" text={out.report}>
              {out.report.split('\n').map((line, i, all) => (
                <span key={i} className={line.startsWith('+ ') ? 'plus' : line.startsWith('− ') ? 'minus' : ''}>
                  {line}
                  {i < all.length - 1 ? '\n' : ''}
                </span>
              ))}
            </CodeBlock>
          </>
        )}
      </section>
    </div>
  );
}
