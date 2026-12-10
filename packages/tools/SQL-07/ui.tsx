/** SQL-07 · the DDL panel of Data Studio: one editable CREATE TABLE per target. */
import { useEffect, useId, useState } from 'react';
import { engineDiagnostic } from '@dataopskit/tool-dat-03/logic';
import { DiagnosticList, useOncePerImport, type StudioPanel, type StudioPanelProps } from '@dataopskit/tool-dat-03/studio';
import {
  collectFacts,
  ddlEditsKept,
  defaultTableName,
  defaultsToUnquoted,
  freshDdlDraft,
  generateDdl,
  isEditedDdl,
  nextDdlDraft,
  TARGET_NAMES,
  TARGETS,
  type DdlDraft,
  type Target,
} from './logic.ts';

export function DdlPanel(props: StudioPanelProps) {
  const { table, importId } = props;
  const facts = useOncePerImport(props, (engine, t) => collectFacts(engine, t));
  const [target, setTarget] = useState<Target>('snowflake');
  const [customName, setCustomName] = useState<{ importId: number; name: string }>();
  const [quotePreference, setQuotePreference] = useState<Partial<Record<Target, boolean>>>({});
  const [draft, setDraft] = useState<DdlDraft | null>(null);
  const [copyMessage, setCopyMessage] = useState('');
  const name = useId();
  const editorId = useId();
  const tableNameId = useId();

  const tableName = customName?.importId === importId ? customName.name : defaultTableName(table?.file.name ?? '');
  const unquotedIdentifiers = quotePreference[target] ?? defaultsToUnquoted(target);
  const result = table && facts.value ? generateDdl(table, target, facts.value, { tableName, unquotedIdentifiers }) : null;
  const generated = result?.sql ?? '';
  // Refresh the editor when the source or DDL settings change, but keep hand edits through a
  // settings change and say so (#5).
  useEffect(() => {
    setDraft((current) => nextDdlDraft(current, generated, target, importId));
    setCopyMessage('');
  }, [generated, importId, target]);
  const text = draft?.importId === importId ? draft.text : generated;
  const edited = draft?.importId === importId && isEditedDdl(draft);
  const kept = ddlEditsKept(draft?.importId === importId ? draft : null, generated, target);
  const editorTarget = edited ? draft.target : target;

  if (!table) {
    return <p className="muted-copy">No file yet. Drop a file, choose one or try a sample to generate a CREATE TABLE from its schema.</p>;
  }
  if (facts.error) return <DiagnosticList diagnostics={[engineDiagnostic(facts.error, 'Checking the data for DDL')]} />;

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopyMessage('Copied the DDL to the clipboard.');
    } catch {
      setCopyMessage('Clipboard unavailable. Select the DDL and copy it.');
    }
  }

  // Import diagnostics are already shown by the studio; show only the DDL's own.
  const own = result ? result.diagnostics.filter((d) => !table.diagnostics.includes(d)) : [];
  return (
    <div className="studio-ddl">
      <fieldset className="ddl-targets">
        <legend className="field-label">Target</legend>
        {TARGETS.map((t) => (
          <label key={t} className="ddl-target">
            <input type="radio" name={name} value={t} checked={target === t} onChange={() => setTarget(t)} /> {TARGET_NAMES[t]}
          </label>
        ))}
      </fieldset>
      <div>
        <label htmlFor={tableNameId} className="field-label">Table name</label>
        <input
          id={tableNameId}
          className="text-input mono"
          value={tableName}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setCustomName({ importId, name: event.target.value })}
        />
      </div>
      <label>
        <input
          type="checkbox"
          checked={unquotedIdentifiers}
          onChange={(event) => setQuotePreference({ ...quotePreference, [target]: event.target.checked })}
        />{' '}
        Unquoted identifiers when valid
      </label>
      {target === 'snowflake' && unquotedIdentifiers && (
        <p className="field-hint">Snowflake stores unquoted names in uppercase.</p>
      )}
      {!result ? <p className="muted-copy">Checking text widths and ranges over every record…</p> : null}
      {result ? <DiagnosticList diagnostics={kept ? [...own, kept] : own} /> : null}
      {result?.sql ? (
        <>
          <div className="result-header">
            <label htmlFor={editorId} className="panel-title">
              {TARGET_NAMES[editorTarget]} DDL (editable)
            </label>
            <button type="button" className="btn btn-subtle" onClick={() => void copy()}>
              Copy DDL
            </button>
          </div>
          <textarea
            id={editorId}
            className="text-input mono ddl-editor"
            spellCheck={false}
            rows={Math.min(30, text.split('\n').length + 1)}
            value={text}
            onChange={(e) => setDraft({ ...(draft ?? freshDdlDraft(generated, target, importId)), text: e.target.value })}
          />
          {text !== generated ? (
            <button type="button" className="btn btn-subtle" onClick={() => setDraft(freshDdlDraft(generated, target, importId))}>
              {kept ? 'Replace with the new DDL' : 'Reset to generated DDL'}
            </button>
          ) : null}
          <p className="muted-copy" role="status" aria-live="polite">
            {copyMessage}
          </p>
        </>
      ) : null}
    </div>
  );
}

export const ddlPanel: StudioPanel = { id: 'SQL-07', label: 'DDL', Component: DdlPanel };
