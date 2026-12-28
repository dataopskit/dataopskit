import { useId, useState, useEffect } from 'react';
import {
  encodeToolHash,
  decodeToolHash,
  watchSharedLinks,
  sendHandoff,
  sessionStore,
  takeHandoff,
} from '@dataopskit/core';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { CodeBlock, DiagnosticText, LabelRow, ResultCue, RunShortcut, useResultCue } from '@dataopskit/ui';
import { SQL_LIST_DIALECTS, SQL_LIST_DIALECT_LABELS, SQL_VALUE_TYPES } from '@dataopskit/sql-list';
import { dat20Tool } from './tool.ts';
import { run, formats, type Options } from './logic.ts';
import { sources } from './parse.ts';

const labels = {
  auto: 'Auto',
  terminal: 'Terminal / CLI',
  markdown: 'Markdown',
  html: 'HTML',
  tsv: 'Spreadsheet (TSV)',
  lines: 'One value per line',
  csv: 'CSV',
  insert: 'INSERT',
  in: 'IN list',
  values: 'VALUES table',
  number: 'Number',
  text: 'Text',
  ...SQL_LIST_DIALECT_LABELS,
};
const sample = dat20Tool.sample;
export interface Dat20ToolUiProps {
  /** Pasted table opened in place from the home page, keeping raw text intact without running. */
  initialPaste?: { text: string };
}

export function Dat20ToolUi({ initialPaste }: Dat20ToolUiProps) {
  const id = useId();
  const [input, setInput] = useState(() =>
    initialPaste ? { ...sample.input, text: initialPaste.text } : sample.input,
  );
  const [options, setOptions] = useState(sample.options);
  const [result, setResult] = useState<ReturnType<typeof run> | null>(null);
  const [include, setInclude] = useState(false);
  const [status, say] = useState(
    initialPaste ? 'Pasted table loaded. Check the header setting before converting.' : '',
  );
  const [columns, setColumns] = useState<string[]>([]);
  const out = result?.ok ? result.output : null;
  const cue = useResultCue({ ready: !!out });
  const list = options.format === 'in' || options.format === 'values';
  async function share() {
    const visible = { text: input.text, table: options.format === 'insert' ? input.table : '' };
    const state = encodeToolHash(
      dat20Tool,
      { options, input: include ? visible : undefined },
      { includeInput: include },
    );
    if (!state.ok) return say(state.message);
    try {
      await navigator.clipboard.writeText(`${location.origin}/tools/${dat20Tool.slug}/${state.hash}`);
      say(include ? 'Link copied with the pasted table.' : 'Link copied without input.');
    } catch {
      say('Clipboard unavailable.');
    }
  }
  function reset() {
    setInclude(false);
    setResult(null);
    say('');
  }
  function configure(change: Partial<Options>) {
    if (change.source !== undefined || change.header !== undefined) {
      setColumns([]);
      change.column = 0;
    }
    setOptions({ ...options, ...change });
    reset();
  }
  function enter(text: string) {
    setInput({ ...input, text });
    configure({ column: 0 });
    setColumns([]);
  }
  function convert(data = input, settings = options) {
    const r = run(data, settings);
    setResult(r);
    say('');
    if (r.ok) setColumns(r.output.columns);
  }
  useEffect(() => {
    if (initialPaste) return;
    function restoreLink(hash: string) {
      const state = decodeToolHash(dat20Tool, hash);
      if (state.ok && !state.input && !state.options) return false;
      reset();
      setColumns([]);
      if (!state.ok)
        setResult({ ok: false, diagnostics: [{ level: 'error', code: 'INVALID_HASH', message: state.message }] });
      else {
        if (state.input) setInput(state.input);
        setOptions(state.options ?? sample.options);
        say('Settings loaded. Select Convert table to continue.');
      }
      return true;
    }
    const link = restoreLink(location.hash);
    const sent = takeHandoff(sessionStore(), dat20Tool);
    if (!link) {
      if (!sent.ok) say(sent.message);
      else if (sent.handoff) {
        setInput(sent.handoff.input);
        setOptions(sent.handoff.options);
        say('Pasted table loaded. Check the header setting before converting.');
      }
    }
    return watchSharedLinks(restoreLink);
  }, []);
  function openSql() {
    if (!out?.query) return;
    const sent = sendHandoff(
      sessionStore(),
      dat20Tool.id,
      { id: 'SQL-04', slug: 'sql-studio' },
      { input: { sql: out.query }, what: 'the pasted table' },
    );
    if (sent.ok) location.assign(sent.href);
    else say(sent.message);
  }
  function select<K extends 'format' | 'source' | 'dialect' | 'valueType'>(
    key: K,
    title: string,
    values: readonly Options[K][],
  ) {
    return (
      <div className="field-group">
        <label className="field-label" htmlFor={id + key}>
          {title}
        </label>
        <select
          className="text-input"
          id={id + key}
          value={options[key]}
          onChange={(e) => configure({ [key]: e.target.value })}
        >
          {values.map((v) => (
            <option key={v} value={v}>
              {v === 'values' && options.dialect === 'bigquery' ? 'UNNEST table' : labels[v]}
            </option>
          ))}
        </select>
      </div>
    );
  }
  return (
    <div className="dat20 tool-stack">
      <form
        className="tool-panel"
        onSubmit={(e) => {
          e.preventDefault();
          cue.arm();
          convert();
        }}
      >
        <div className="field-group">
          <LabelRow sample={input.text === sample.input.text}>
            <label className="field-label" htmlFor={id}>
              Pasted table
            </label>
          </LabelRow>
          <textarea
            id={id}
            rows={8}
            spellCheck={false}
            autoComplete="off"
            className="text-input mono"
            value={input.text}
            onChange={(e) => enter(e.target.value)}
            onPaste={(e) => {
              const text = e.clipboardData.getData('text/plain');
              const markup = e.clipboardData.getData('text/html');
              if (
                (options.source === 'html' || (options.source === 'auto' && !text.includes('\t'))) &&
                /<table\b/i.test(markup)
              ) {
                e.preventDefault();
                enter(markup);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                convert();
              }
            }}
          />
          <p className="field-hint">
            Paste terminal output, cells, a Markdown table or HTML. Uncheck the header for a list of values.
          </p>
        </div>
        <label>
          <input
            type="checkbox"
            checked={options.header}
            onChange={(e) => configure({ header: e.target.checked })}
          />{' '}
          First row contains column names
        </label>
        <div className="fields">
          {select('source', 'Source format', sources)}
          {select('format', 'Output format', formats)}
          {(list || options.format === 'insert') && select('dialect', 'SQL dialect', SQL_LIST_DIALECTS)}
          {options.format === 'insert' && (
            <div className="field-group">
              <label className="field-label" htmlFor={id + 'table'}>
                Target table
              </label>
              <input
                id={id + 'table'}
                className="text-input mono"
                value={input.table}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => {
                  setInput({ ...input, table: e.target.value });
                  reset();
                }}
              />
            </div>
          )}
          {list && (
            <>
              <div className="field-group">
                <label className="field-label" htmlFor={id + 'column'}>
                  Column
                </label>
                {columns.length ? (
                  <select
                    className="text-input"
                    id={id + 'column'}
                    value={options.column}
                    onChange={(e) => configure({ column: Number(e.target.value) })}
                  >
                    {columns.map((name, i) => (
                      <option key={i} value={i}>
                        {i + 1}. {name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="text-input"
                    id={id + 'column'}
                    type="number"
                    min={1}
                    max={100}
                    value={options.column + 1}
                    onChange={(e) => configure({ column: Math.max(0, Number(e.target.value) - 1) })}
                  />
                )}
              </div>
              {select('valueType', 'Value type', SQL_VALUE_TYPES)}
              <label>
                <input
                  type="checkbox"
                  checked={options.deduplicate}
                  onChange={(e) => configure({ deduplicate: e.target.checked })}
                />{' '}
                Remove duplicates
              </label>
            </>
          )}
        </div>
        <div className="button-row">
          <button className="btn btn-primary" type="submit">
            Convert table
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              replaceFieldText(id, sample.input.text);
              setInclude(false);
              setInput(sample.input);
              setOptions(sample.options);
              cue.arm();
              convert(sample.input, sample.options);
            }}
          >
            Try a sample
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              replaceFieldText(id, '');
              enter('');
              setInput({ text: '', table: '' });
            }}
          >
            Clear
          </button>
          <RunShortcut />
        </div>
        <ResultCue cue={cue} />
        <div className="share-box">
          <div className="share-row">
            <button type="button" className="btn btn-subtle" onClick={share}>
              Copy share link
            </button>
            <label>
              <input
                type="checkbox"
                checked={include}
                onChange={(e) => {
                  setInclude(e.target.checked);
                  say('');
                }}
              />{' '}
              Include input in link
            </label>
          </div>
          <p className="field-hint">
            {include
              ? 'Anyone with this link can read the full paste, including HTML source.'
              : 'Shares settings only. Pasted cells and table names stay out of the link.'}
          </p>
        </div>
      </form>
      <section ref={cue.resultRef} className="tool-panel result-panel" aria-label="Converted table">
        <h2 className="panel-title">Result</h2>
        {!result && <p className="muted-copy">Choose an output format and select Convert table.</p>}
        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d) => (
              <p key={d.code} className="diagnostic diagnostic-error">
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}
        {out && (
          <>
            <p className="result-note">
              {labels[out.detected as keyof typeof labels]} · {out.rowCount} rows · {out.columns.length} columns
              {out.rowCount > 12 ? ' · Previewing 12 rows' : ''}
            </p>
            <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Parsed rows">
              <table className="studio-table">
                <thead>
                  <tr>
                    {out.columns.map((name, i) => (
                      <th key={i} scope="col">
                        {name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {out.preview.map((row, i) => (
                    <tr key={i}>
                      {row.map((v, j) => (
                        <td key={j}>{v}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {out.stats && <p className="result-note">{out.stats}</p>}
            {result?.diagnostics.map((d) => (
              <p key={d.code} className="result-note">
                {d.message}
              </p>
            ))}
            <CodeBlock label="Converted output" data-field="output" text={out.text} />
            {out.query ? (
              <button type="button" className="btn" onClick={openSql}>
                Open table in SQL Studio
              </button>
            ) : (
              <p className="muted-copy">
                Use unique column names and a smaller paste to open this table in SQL Studio.
              </p>
            )}
          </>
        )}
        <p className="toast-status" role="status">
          {status}
        </p>
      </section>
    </div>
  );
}
