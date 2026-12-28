import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { Diagnostic, ToolResult } from '@dataopskit/core';
import { useLiveRun } from '@dataopskit/core/live';
import {
  DiagnosticText,
  FieldError,
  type FileDropOptions,
  FilePicker,
  LabelRow,
  LiveStatus,
  ResultCue,
  RunShortcut,
  StaleNotice,
  useFileDrop,
  useResultCue,
} from '@dataopskit/ui';
import { replaceFieldText } from '@dataopskit/core/replace-field-text';
import {
  MAX_INPUT_BYTES,
  convertConfig,
  liveSized,
  type ConfigFormat,
  type ConverterOptions,
  type ConverterOutput,
  type SourceFormat,
} from './logic.ts';
import { swe07Tool } from './tool.ts';

const FORMAT_LABELS: Record<ConfigFormat, string> = {
  yaml: 'YAML',
  json: 'JSON',
  toml: 'TOML',
};

const EXTENSIONS: Record<ConfigFormat, string> = {
  yaml: 'yaml',
  json: 'json',
  toml: 'toml',
};

const MIME_TYPES: Record<ConfigFormat, string> = {
  yaml: 'application/yaml;charset=utf-8',
  json: 'application/json;charset=utf-8',
  toml: 'application/toml;charset=utf-8',
};

function downloadText(filename: string, text: string, mime: string) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export interface Swe07ToolUiProps {
  initialFile?: File;
  initialPaste?: { text: string; sourceFormat?: ConverterOptions['sourceFormat'] };
}

export function Swe07ToolUi({ initialFile, initialPaste }: Swe07ToolUiProps) {
  const inputId = useId();
  const sourceId = useId();
  const targetId = useId();
  const indentId = useId();
  const outputId = useId();
  const errorId = useId();

  const [text, setText] = useState(initialPaste?.text ?? (initialFile ? '' : swe07Tool.sample.input.text));
  const [options, setOptions] = useState<ConverterOptions>({
    ...swe07Tool.sample.options,
    ...(initialPaste?.sourceFormat ? { sourceFormat: initialPaste.sourceFormat } : {}),
  });
  const [result, setResult] = useState<ToolResult<ConverterOutput> | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Diagnostic[]>([]);
  const [message, setMessage] = useState('');

  const revision = useRef(0);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const [file, setFile] = useState<File>();
  const [fileError, setFileError] = useState('');
  const [reading, setReading] = useState(false);
  // Failed reads and rejections can leave a previous result on screen; only announce a requested run.
  const [requested, setRequested] = useState(false);

  function resetFile(error = '') {
    revision.current++;
    setReading(false);
    setRequested(false);
    setFileError(error);
    if (!error) setFile(undefined);
  }

  async function open(next: File, announce = true) {
    setRequested(false);
    if (next.size > MAX_INPUT_BYTES) return resetFile('Use a file of 1 MiB or less.');
    const token = ++revision.current;
    setFileError('');
    setMessage('');
    setReading(true);
    try {
      const bytes = await next.arrayBuffer();
      if (token !== revision.current) return;
      const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      setReading(false);
      setFile(next);
      if (liveSized(value)) {
        setText(value);
        if (announce) requestResult();
        runNow(value, optionsRef.current);
      } else {
        handleTextChange(value);
      }
    } catch {
      if (token === revision.current) resetFile('Could not read the file as UTF-8.');
    }
  }

  const small = useMemo(() => liveSized(text), [text]);
  const liveValues = (t: string, o: ConverterOptions) => [t, o.sourceFormat, o.targetFormat, o.indent];

  const live = useLiveRun(
    () => {
      if (!text.trim()) {
        setFieldErrors([]);
        setResult(null);
        return;
      }
      const next = convertConfig({ text }, options);
      if (!next.ok) {
        setFieldErrors(next.diagnostics);
        setResult((current) => (current?.ok ? current : null));
      } else {
        setFieldErrors([]);
        setResult(next);
      }
    },
    liveValues(text, options),
    { enabled: small },
  );

  // Run the sample automatically on initial load without triggering a follow-up live run.
  useEffect(() => {
    if (initialFile) {
      void open(initialFile, false);
      return;
    }
    if (initialPaste) {
      live.pause();
      setMessage('Loaded your paste. Select Convert to run.');
      return;
    }
    const initial = convertConfig(swe07Tool.sample.input, swe07Tool.sample.options);
    live.handled(liveValues(swe07Tool.sample.input.text, swe07Tool.sample.options));
    setResult(initial);
  }, []);

  function runNow(nextText: string, nextOptions: ConverterOptions) {
    live.handled(liveValues(nextText, nextOptions));
    setFieldErrors([]);
    setMessage('');
    setResult(convertConfig({ text: nextText }, nextOptions));
  }

  function requestResult() {
    setRequested(true);
    cue.arm();
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!reading) {
      requestResult();
      runNow(text, options);
    }
  }

  function handleTextChange(nextText: string) {
    setRequested(false);
    setText(nextText);
    setMessage('');
    if (!liveSized(nextText)) {
      setResult(null);
      setFieldErrors([]);
    }
  }

  function handleOptionsChange(nextOptions: ConverterOptions) {
    setRequested(false);
    setOptions(nextOptions);
    setMessage('');
    if (!liveSized(text)) {
      setResult(null);
      setFieldErrors([]);
    }
  }

  async function copyOutput(value: string, target: ConfigFormat) {
    try {
      await navigator.clipboard.writeText(value);
      setMessage(`${FORMAT_LABELS[target]} output copied.`);
    } catch {
      setMessage('Clipboard unavailable. Select and copy the text manually.');
    }
  }

  const pendingRun = live.pending;
  const stale = fieldErrors.length > 0 && !!result?.ok;
  const copyDisabled = reading || !result?.ok || pendingRun || stale;
  const cue = useResultCue({ ready: requested && !!result?.ok && !pendingRun && !stale, busy: reading });

  const picker: FileDropOptions = {
    onFiles: files => void open(files[0]!),
    onReject: resetFile,
  };
  const { dropProps } = useFileDrop(picker);

  return (
    <div className="tool-workbench" data-tool-id="SWE-07">
      <form className="tool-panel" onSubmit={handleSubmit} {...dropProps} noValidate>
        <div className="field-group">
          <LabelRow sample={!file && text === swe07Tool.sample.input.text}>
            <label className="field-label" htmlFor={inputId}>
              Config document (YAML, JSON, or TOML)
            </label>
          </LabelRow>
          <FilePicker {...picker} label="Configuration file" accept=".yml,.yaml,.json,.toml" selection={file ? [file] : []}
            hint="UTF-8 text up to 1 MiB."
            actions={
              <button
                type="button"
                className="btn"
                onClick={() => {
                  const { input, options: sampleOpts } = swe07Tool.sample;
                  replaceFieldText(inputId, input.text);
                  resetFile();
                  setText(input.text);
                  setOptions(sampleOpts);
                  requestResult();
                  runNow(input.text, sampleOpts);
                }}
              >
                Try a sample
              </button>
            } />
          {reading && <p role="status">Reading file…</p>}
          {fileError && <p className="field-error" role="alert">FILE_INPUT — {fileError}</p>}
          <textarea
            id={inputId}
            className="text-input mono"
            rows={14}
            spellCheck={false}
            autoComplete="off"
            placeholder={'service: api\nport: 8080'}
            value={text}
            onChange={(e) => { resetFile(); handleTextChange(e.target.value); }}
            onKeyDown={(e: KeyboardEvent<HTMLTextAreaElement>) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                if (!reading) {
                  requestResult();
                  runNow(text, options);
                }
              }
            }}
            aria-invalid={fieldErrors.length > 0 || undefined}
            aria-describedby={fieldErrors.length > 0 ? errorId : undefined}
          />
          <p className="field-hint">
            Parsed with YAML 1.2 Core Schema, strict RFC 8259 JSON, or TOML 1.0.
          </p>
          <FieldError id={errorId} problems={fieldErrors} />
        </div>

        <div className="swe07-controls">
          <div className="field-group">
            <label className="field-label" htmlFor={sourceId}>
              Source format
            </label>
            <select
              id={sourceId}
              className="text-input"
              value={options.sourceFormat}
              onChange={(e) =>
                handleOptionsChange({
                  ...options,
                  sourceFormat: e.target.value as SourceFormat,
                })
              }
            >
              <option value="auto">Auto-detect</option>
              <option value="yaml">YAML (1.2 Core)</option>
              <option value="json">JSON (strict)</option>
              <option value="toml">TOML (1.0)</option>
            </select>
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor={targetId}>
              Target format
            </label>
            <select
              id={targetId}
              className="text-input"
              value={options.targetFormat}
              onChange={(e) =>
                handleOptionsChange({
                  ...options,
                  targetFormat: e.target.value as ConfigFormat,
                })
              }
            >
              <option value="json">JSON</option>
              <option value="yaml">YAML</option>
              <option value="toml">TOML</option>
            </select>
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor={indentId}>
              Indentation
            </label>
            <select
              id={indentId}
              className="text-input"
              value={String(options.indent)}
              disabled={options.targetFormat === 'toml'}
              onChange={(e) =>
                handleOptionsChange({
                  ...options,
                  indent: Number(e.target.value) === 4 ? 4 : 2,
                })
              }
            >
              <option value="2">2 spaces</option>
              <option value="4">4 spaces</option>
            </select>
          </div>
        </div>

        <div className="button-row">
          <button type="submit" disabled={reading} className="btn btn-primary">
            Convert
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              replaceFieldText(inputId, '');
              live.handled(liveValues('', options));
              resetFile();
              setText('');
              setFieldErrors([]);
              setResult(null);
              setMessage('');
            }}
          >
            Clear
          </button>
          <RunShortcut />
        </div>
        <ResultCue cue={cue} />

        <p className="field-hint">
          {small
            ? 'Converts as you type; Convert runs at once. Share links are disabled because configs often contain secrets.'
            : 'Over 64 KiB: live conversion as you type is off. Select Convert to run.'}
        </p>
      </form>

      <section
        ref={cue.resultRef}
        className="tool-panel result-panel"
        aria-label="Conversion result"
        data-live={pendingRun ? 'updating' : stale ? 'stale' : undefined}
      >
        <div className="result-header">
          <h2 className="panel-title">Result</h2>
          <LiveStatus updating={pendingRun} stale={stale} />
          <div className="swe07-actions">
            <button
              type="button"
              className="btn btn-subtle"
              disabled={copyDisabled}
              onClick={() =>
                result?.ok && void copyOutput(result.output.formatted, result.output.targetFormat)
              }
            >
              Copy output
            </button>
            <button
              type="button"
              className="btn btn-subtle"
              disabled={copyDisabled}
              onClick={() => {
                if (!result?.ok) return;
                const fmt = result.output.targetFormat;
                downloadText(`converted.${EXTENSIONS[fmt]}`, result.output.formatted, MIME_TYPES[fmt]);
                setMessage(`Downloaded converted.${EXTENSIONS[fmt]}.`);
              }}
            >
              Download
            </button>
          </div>
        </div>

        {!result && (
          <p className="muted-copy">
            Paste YAML, JSON, or TOML: it validates and converts as you type, or select Convert.
          </p>
        )}

        {result && !result.ok && (
          <div role="alert" className="diagnostic-list">
            {result.diagnostics.map((d) => (
              <p className="diagnostic diagnostic-error" key={d.code}>
                <DiagnosticText code={d.code} message={d.message} level={d.level} />
              </p>
            ))}
          </div>
        )}

        {result?.ok && (
          <>
            {stale ? (
              <StaleNotice stale />
            ) : (
              <p role="status" data-field="summary">
                Valid {FORMAT_LABELS[result.output.sourceFormat]}
                {result.output.autoDetected ? ' (auto-detected)' : ''}
                {result.output.sameFormat
                  ? ` — reformatted as ${FORMAT_LABELS[result.output.targetFormat]}.`
                  : ` → ${FORMAT_LABELS[result.output.targetFormat]}.`}
              </p>
            )}

            {result.diagnostics.length > 0 && (
              <div className="diagnostic-list swe07-warnings">
                {result.diagnostics.map((d) => (
                  <p className="diagnostic diagnostic-warning" key={d.code} data-warning-code={d.code}>
                    <DiagnosticText code={d.code} message={d.message} level={d.level} />
                  </p>
                ))}
              </div>
            )}

            <label className="field-label" htmlFor={outputId}>
              Converted {FORMAT_LABELS[result.output.targetFormat]}
            </label>
            <textarea
              id={outputId}
              className="text-input mono"
              rows={16}
              readOnly
              spellCheck={false}
              value={result.output.formatted}
            />

            <dl className="kv-grid">
              <div className="kv-item">
                <dt>Source format</dt>
                <dd data-field="sourceFormat">{FORMAT_LABELS[result.output.sourceFormat]}</dd>
              </div>
              <div className="kv-item">
                <dt>Target format</dt>
                <dd data-field="targetFormat">{FORMAT_LABELS[result.output.targetFormat]}</dd>
              </div>
              <div className="kv-item">
                <dt>Root type</dt>
                <dd data-field="rootType">{result.output.rootType}</dd>
              </div>
              <div className="kv-item">
                <dt>Keys</dt>
                <dd data-field="keyCount">{result.output.keyCount.toLocaleString('en-US')}</dd>
              </div>
              <div className="kv-item">
                <dt>Input bytes</dt>
                <dd data-field="inputBytes">{result.output.inputBytes.toLocaleString('en-US')}</dd>
              </div>
              <div className="kv-item">
                <dt>Output bytes</dt>
                <dd data-field="outputBytes">{result.output.outputBytes.toLocaleString('en-US')}</dd>
              </div>
            </dl>
          </>
        )}

        <p className="toast-status" role="status" aria-live="polite">
          {message}
        </p>
      </section>
    </div>
  );
}
