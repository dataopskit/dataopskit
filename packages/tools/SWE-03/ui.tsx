import { useEffect, useId, useRef, useState } from 'react';
import {
  CodeBlock,
  DiagnosticText,
  type FileDropOptions,
  FilePicker,
  LabelRow,
  ResultCue,
  RunShortcut,
  useFileDrop,
  useResultCue,
} from '@dataopskit/ui';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import { swe03Tool as tool } from './tool.ts';
import { MAX_BYTES, run, type Options } from './logic.ts';

export interface Swe03ToolUiProps {
  initialFile?: File;
  initialBefore?: string;
  initialFormat?: Options['format'];
}

export function Swe03ToolUi({ initialFile, initialBefore, initialFormat }: Swe03ToolUiProps) {
  const id = useId();
  const [input, setInput] = useState(
    initialBefore !== undefined
      ? { before: initialBefore, after: '' }
      : initialFile
        ? { before: '', after: '' }
        : tool.sample.input,
  );
  const [options, setOptions] = useState<Options>({
    ...tool.sample.options,
    ...(initialFormat ? { format: initialFormat } : {}),
  });
  const [result, setResult] = useState<ReturnType<typeof run> | null>(null);
  type Side = 'before' | 'after';
  const revision = useRef({ before: 0, after: 0 });
  const [files, setFiles] = useState<Partial<Record<Side, File>>>({});
  const [errors, setErrors] = useState({ before: '', after: '' });
  const [reading, setReading] = useState({ before: false, after: false });
  const busy = reading.before || reading.after;

  function resetSide(side: Side, error = '') {
    revision.current[side]++;
    setReading(prev => ({ ...prev, [side]: false }));
    setErrors(prev => ({ ...prev, [side]: error }));
    setResult(null);
    if (!error) setFiles(prev => ({ ...prev, [side]: undefined }));
  }

  async function open(side: Side, file: File) {
    if (file.size > MAX_BYTES) return resetSide(side, 'Use up to 128 KiB per side.');
    const token = ++revision.current[side];
    setResult(null);
    setErrors(prev => ({ ...prev, [side]: '' }));
    setReading(prev => ({ ...prev, [side]: true }));
    try {
      const bytes = await file.arrayBuffer();
      if (token !== revision.current[side]) return;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      setInput(prev => ({ ...prev, [side]: text }));
      setFiles(prev => ({ ...prev, [side]: file }));
      setReading(prev => ({ ...prev, [side]: false }));
    } catch {
      if (token === revision.current[side]) resetSide(side, 'Could not read the file as UTF-8.');
    }
  }
  const out = result?.ok ? result.output : null;
  const cue = useResultCue({ ready: !!out, busy });
  useEffect(() => {
    if (initialFile) void open('before', initialFile);
  }, []);
  function compare() {
    if (!busy) {
      cue.arm();
      setResult(run(input, options));
    }
  }
  const pickerFor = (side: Side): FileDropOptions => ({
    onFiles: list => void open(side, list[0]!),
    onReject: message => resetSide(side, message),
  });
  const pickers = { before: pickerFor('before'), after: pickerFor('after') };
  const before = useFileDrop(pickers.before);
  const after = useFileDrop(pickers.after);
  const zones = { before, after };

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
            <div className="field-group" key={k} {...zones[k].dropProps}>
              <LabelRow sample={!files[k] && input[k] === tool.sample.input[k]}>
                <label htmlFor={id + k} className="field-label">
                  {k === 'before' ? 'Before' : 'After'}
                </label>
              </LabelRow>
              <FilePicker {...pickers[k]} label={k === 'before' ? 'Before file' : 'After file'}
                hint="UTF-8 text up to 128 KiB." selection={files[k] ? [files[k]] : []}
                actions={
                  k === 'before' ? (
                    <button
                      className="btn"
                      type="button"
                      onClick={() => {
                        replaceFieldText(id + 'before', tool.sample.input.before);
                        replaceFieldText(id + 'after', tool.sample.input.after);
                        resetSide('before');
                        resetSide('after');
                        setInput(tool.sample.input);
                        setOptions(tool.sample.options);
                        cue.arm();
                        setResult(run(tool.sample.input, tool.sample.options));
                      }}
                    >
                      Try a sample
                    </button>
                  ) : undefined
                } />
              {reading[k] && <p role="status">Reading file…</p>}
              {errors[k] && <p role="alert" className="field-error">FILE_INPUT — {errors[k]}</p>}
              <textarea
                className="text-input mono"
                spellCheck={false}
                autoComplete="off"
                placeholder={k === 'before' ? 'Paste or drop the before version…' : 'Paste or drop the after version…'}
                id={id + k}
                rows={10}
                value={input[k]}
                onChange={(e) => {
                  resetSide(k);
                  const text = e.target.value;
                  setInput(prev => ({ ...prev, [k]: text }));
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
          <button className="btn btn-primary" type="submit" aria-disabled={busy || undefined}>
            Compare
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              replaceFieldText(id + 'before', '');
              replaceFieldText(id + 'after', '');
              resetSide('before');
              resetSide('after');
              setInput({ before: '', after: '' });
              setResult(null);
            }}
          >
            Clear
          </button>
          <RunShortcut />
        </div>
        <ResultCue cue={cue} />
      </form>
      <section ref={cue.resultRef} className="tool-panel result-panel" aria-label="Comparison result">
        <h2 className="panel-title">Result</h2>
        {!result && <p className="muted-copy">Compare both versions to see what changed.</p>}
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
