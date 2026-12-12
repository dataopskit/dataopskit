/** DAT-04 · the Convert panel of Data Studio: pick a format, check the types, save the file. */
import { useEffect, useId, useRef, useState } from 'react';
import { ENGINE_FORMATS, EXPORT_ROW_CAP, FORMAT_LABELS, overCapMessage } from '@dataopskit/tool-dat-03/export';
import type { DataDiagnostic } from '@dataopskit/tool-dat-03/logic';
import { DiagnosticList, formatBytes, saveFile, type StudioPanel, type StudioPanelProps } from '@dataopskit/tool-dat-03/studio';
import { SchemaTable } from '@dataopskit/tool-dat-03/ui';
import {
  COMPRESSION_CHOICES,
  COMPRESSION_LABELS,
  conversionNotes,
  convertTable,
  DEFAULT_SETTINGS,
  DELIMITER_CHOICES,
  DELIMITER_LABELS,
  outputName,
  suggestedFormat,
  type ConvertSettings,
} from './logic.ts';

export function ConvertPanel({ engine, table, importId, retype }: StudioPanelProps) {
  // Null until the user picks a format: until then each file starts from the one suggested for it.
  const [picked, setPicked] = useState<ConvertSettings['format'] | null>(null);
  const [options, setOptions] = useState(DEFAULT_SETTINGS);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [diagnostics, setDiagnostics] = useState<DataDiagnostic[]>([]);
  const controller = useRef<AbortController | null>(null);
  const ids = useId();

  const reset = () => {
    controller.current?.abort();
    controller.current = null;
    setBusy(false);
    setMessage('');
    setDiagnostics([]);
  };
  // A new file, a changed type or leaving the page stops a conversion of the old one.
  useEffect(() => reset, [importId]);

  if (!table) {
    return <p className="muted-copy">No file yet. Drop a file, choose one or try a sample to convert it to CSV, JSON, NDJSON or Parquet.</p>;
  }

  const settings: ConvertSettings = { ...options, format: picked ?? suggestedFormat(table.format) };
  const change = (next: Partial<ConvertSettings>) => {
    reset();
    if (next.format) setPicked(next.format);
    setOptions((current) => ({ ...current, ...next }));
  };
  const tooLong = table.rowCount > EXPORT_ROW_CAP;
  const fileName = outputName(table.file.name, settings);

  async function convert() {
    if (!engine || !table || busy) return;
    const abort = new AbortController();
    controller.current = abort;
    setBusy(true);
    setDiagnostics([]);
    setMessage(`Writing ${fileName}…`);
    const outcome = await convertTable(engine, table, settings, { signal: abort.signal });
    // Superseded by a new file or setting, which has already reset the panel.
    if (controller.current !== abort) return;
    controller.current = null;
    setBusy(false);
    if (!outcome.ok) {
      setMessage('');
      setDiagnostics(outcome.diagnostics);
      return;
    }
    saveFile(outcome.file, fileName);
    const { rows, bytes } = outcome.file;
    setMessage(`Saved ${fileName}: ${rows.toLocaleString('en-US')} ${rows === 1 ? 'row' : 'rows'}, ${formatBytes(bytes.byteLength)}. Built in this tab; nothing was uploaded.`);
  }

  return (
    <div className="studio-convert">
      <h2 className="panel-title">Convert to</h2>
      <fieldset className="ddl-targets">
        <legend className="field-label">Format</legend>
        {ENGINE_FORMATS.map((format) => (
          <label key={format} className="ddl-target">
            <input type="radio" name={`${ids}-format`} value={format} checked={settings.format === format} onChange={() => change({ format })} /> {FORMAT_LABELS[format]}
          </label>
        ))}
      </fieldset>
      {settings.format === 'csv' ? (
        <div className="convert-options">
          <label htmlFor={`${ids}-delimiter`} className="field-label">
            Output delimiter
          </label>
          <select
            id={`${ids}-delimiter`}
            className="text-input"
            value={settings.delimiter}
            onChange={(e) => change({ delimiter: e.target.value as ConvertSettings['delimiter'] })}
          >
            {DELIMITER_CHOICES.map((d) => (
              <option key={d} value={d}>
                {DELIMITER_LABELS[d]}
              </option>
            ))}
          </select>
          <label>
            <input type="checkbox" checked={settings.header} onChange={(e) => change({ header: e.target.checked })} /> Header row
          </label>
        </div>
      ) : null}
      {settings.format === 'parquet' ? (
        <div className="convert-options">
          <label htmlFor={`${ids}-compression`} className="field-label">
            Compression
          </label>
          <select
            id={`${ids}-compression`}
            className="text-input"
            value={settings.compression}
            onChange={(e) => change({ compression: e.target.value as ConvertSettings['compression'] })}
          >
            {COMPRESSION_CHOICES.map((c) => (
              <option key={c} value={c}>
                {COMPRESSION_LABELS[c]}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      <h2 className="panel-title">Check the column types</h2>
      {table.format.kind === 'CSV' ? (
        <p className="muted-copy">
          Types are worked out from every record. If one is wrong, pick another. <code>VARCHAR</code> keeps the values exactly as written.
        </p>
      ) : null}
      <SchemaTable table={table} retype={retype} />

      <h2 className="panel-title">What changes</h2>
      <ul className="convert-notes">
        {conversionNotes(table, settings).map((note) => (
          <li key={note}>{note}</li>
        ))}
      </ul>

      {tooLong ? (
        <DiagnosticList diagnostics={[{ level: 'error', code: 'EXPORT_LIMIT', message: overCapMessage() }]} />
      ) : (
        <div className="button-row">
          <button type="button" className="btn btn-primary" disabled={!engine || busy} onClick={() => void convert()}>
            {busy ? 'Converting…' : `Convert and save ${settings.format === 'csv' && settings.delimiter === '\t' ? 'TSV' : FORMAT_LABELS[settings.format]}`}
          </button>
          {busy ? (
            <button type="button" className="btn btn-subtle" onClick={() => controller.current?.abort()}>
              Cancel
            </button>
          ) : null}
        </div>
      )}
      <p className="muted-copy studio-download-status" role="status" aria-live="polite">
        {message}
      </p>
      <DiagnosticList diagnostics={diagnostics} />
    </div>
  );
}

export const convertPanel: StudioPanel = { id: 'DAT-04', label: 'Convert', Component: ConvertPanel };
