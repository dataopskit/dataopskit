/** DAT-12 · the Rules panel of Data Studio: draft data-quality rules from the profile, one checkbox per rule. */
import { useEffect, useId, useState } from 'react';
import { engineDiagnostic } from '@dataopskit/tool-dat-03/logic';
import { DiagnosticList, useOncePerImport, type StudioPanel, type StudioPanelProps } from '@dataopskit/tool-dat-03/studio';
import {
  collectRuleFacts,
  DBT_SYNTAXES,
  DBT_SYNTAX_NAMES,
  DEFAULT_ACCEPTED_VALUES,
  emitRules,
  FILE_NAMES,
  FORMAT_NAMES,
  FORMATS,
  inferRules,
  MAX_ACCEPTED_VALUES,
  MIN_ACCEPTED_VALUES,
  nameProblem,
  ruleName,
  type CustomName,
  type DbtSyntax,
  type Format,
  type Rule,
} from './logic.ts';

const KIND_NAMES: Record<Rule['kind'], string> = {
  not_null: 'not null',
  unique: 'unique',
  accepted_values: 'accepted values',
  range: 'range',
};

function ruleDetail(rule: Rule): string {
  if (rule.kind === 'accepted_values') return rule.values!.map((v) => (v === '' ? '(empty text)' : v)).join(', ');
  return '';
}

export function RulesPanel(props: StudioPanelProps) {
  const { table, importId } = props;
  const collected = useOncePerImport(props, (engine, t) => collectRuleFacts(engine, t));
  const [format, setFormat] = useState<Format>('dbt');
  const [dbtSyntax, setDbtSyntax] = useState<DbtSyntax>('arguments');
  const [customName, setCustomName] = useState<CustomName>();
  const [limitText, setLimitText] = useState(String(DEFAULT_ACCEPTED_VALUES));
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const [copyMessage, setCopyMessage] = useState('');
  const radioName = useId();
  const nameId = useId();
  const limitId = useId();
  const syntaxId = useId();
  const outputId = useId();

  // A new file starts from the suggested defaults again.
  useEffect(() => {
    setChosen({});
    setCopyMessage('');
  }, [importId]);

  if (!table) {
    return <p className="muted-copy">No file yet. Drop a file, choose one or try a sample to draft dbt tests, SodaCL checks or a Great Expectations suite from its profile.</p>;
  }
  if (collected.error) return <DiagnosticList diagnostics={[engineDiagnostic(collected.error, 'Profiling the file for rules')]} />;
  if (!collected.value) return <p className="muted-copy">Profiling all {table.rowCount.toLocaleString('en-US')} records for rules…</p>;

  const fileName = table.file.name;
  const name = ruleName(fileName, customName);
  const limitNumber = Number(limitText);
  const limitValid = Number.isInteger(limitNumber) && limitNumber >= MIN_ACCEPTED_VALUES && limitNumber <= MAX_ACCEPTED_VALUES;
  const { rules, skipped } = inferRules(collected.value.facts, { maxAcceptedValues: limitValid ? limitNumber : DEFAULT_ACCEPTED_VALUES });
  const isOn = (r: Rule) => chosen[r.id] ?? r.defaultOn;
  const selected = rules.filter(isOn);
  const problem = nameProblem(name);
  const text = problem ? '' : emitRules(format, selected, { name: name.trim(), dbtSyntax });
  const own = collected.value.diagnostics.filter((d) => !table.diagnostics.includes(d));

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopyMessage(`Copied ${FILE_NAMES[format](name.trim())} to the clipboard.`);
    } catch {
      setCopyMessage('Clipboard unavailable. Select the text and copy it.');
    }
  }

  return (
    <div className="studio-rules">
      {own.length > 0 ? <DiagnosticList diagnostics={own} /> : null}
      <fieldset className="ddl-targets">
        <legend className="field-label">Format</legend>
        {FORMATS.map((f) => (
          <label key={f} className="ddl-target">
            <input type="radio" name={radioName} value={f} checked={format === f} onChange={() => setFormat(f)} /> {FORMAT_NAMES[f]}
          </label>
        ))}
      </fieldset>
      <div className="rules-options">
        <div className="field-group">
          <label htmlFor={nameId} className="field-label">
            {format === 'dbt' ? 'Model name' : format === 'sodacl' ? 'Dataset name' : 'Suite name'}
          </label>
          <input id={nameId} className="text-input mono" value={name} maxLength={200} spellCheck={false} onChange={(e) => setCustomName({ fileName, name: e.target.value })} />
        </div>
        <div className="field-group">
          <label htmlFor={limitId} className="field-label">
            Accepted values: at most
          </label>
          <input
            id={limitId}
            className="text-input mono rules-limit"
            type="number"
            inputMode="numeric"
            min={MIN_ACCEPTED_VALUES}
            max={MAX_ACCEPTED_VALUES}
            value={limitText}
            aria-invalid={!limitValid}
            onChange={(e) => setLimitText(e.target.value)}
          />
        </div>
        {format === 'dbt' ? (
          <div className="field-group">
            <label htmlFor={syntaxId} className="field-label">
              dbt version
            </label>
            <select id={syntaxId} className="text-input" value={dbtSyntax} onChange={(e) => setDbtSyntax(e.target.value as DbtSyntax)}>
              {DBT_SYNTAXES.map((s) => (
                <option key={s} value={s}>
                  {DBT_SYNTAX_NAMES[s]}
                </option>
              ))}
            </select>
          </div>
        ) : null}
      </div>
      {!limitValid ? (
        <p className="muted-copy" role="status">
          Enter a whole number from {MIN_ACCEPTED_VALUES} to {MAX_ACCEPTED_VALUES}. Using {DEFAULT_ACCEPTED_VALUES} until then.
        </p>
      ) : null}

      <fieldset className="rules-list">
        <legend className="panel-title">
          Suggested rules ({selected.length} of {rules.length} chosen)
        </legend>
        {rules.length === 0 ? <p className="muted-copy">No rule is suggested for this file.</p> : null}
        <ul>
          {rules.map((r) => (
            <li key={r.id} className="rules-item">
              <label className="rules-check">
                <input type="checkbox" checked={isOn(r)} onChange={(e) => setChosen((prev) => ({ ...prev, [r.id]: e.target.checked }))} />
                <span className="mono">{KIND_NAMES[r.kind]}</span> <span className="dv-text rules-column">{r.column}</span>
                {r.label ? <span className="badge">{r.label}</span> : null}
              </label>
              {ruleDetail(r) ? <span className="rules-detail mono">{ruleDetail(r)}</span> : null}
              <span className="muted-copy rules-reason">{r.reason}</span>
            </li>
          ))}
        </ul>
      </fieldset>
      {skipped.length > 0 ? (
        <details className="rules-skipped">
          <summary>Not suggested ({skipped.length})</summary>
          <ul>
            {skipped.map((s, i) => (
              <li key={i}>
                {s.column ? <span className="dv-text rules-column">{s.column}</span> : null} {s.message}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {problem ? (
        <p className="muted-copy" role="alert">
          {problem}
        </p>
      ) : (
        <>
          <div className="result-header">
            <label htmlFor={outputId} className="panel-title">
              {FORMAT_NAMES[format]} · {FILE_NAMES[format](name.trim())}
            </label>
            <button type="button" className="btn btn-subtle" onClick={() => void copy()}>
              Copy rules
            </button>
          </div>
          <textarea
            id={outputId}
            className="text-input mono ddl-editor"
            readOnly
            spellCheck={false}
            rows={Math.min(30, text.split('\n').length + 1)}
            value={text}
          />
        </>
      )}
      <p className="muted-copy" role="status" aria-live="polite">
        {copyMessage}
      </p>
    </div>
  );
}

export const rulesPanel: StudioPanel = { id: 'DAT-12', label: 'Rules', Component: RulesPanel };
