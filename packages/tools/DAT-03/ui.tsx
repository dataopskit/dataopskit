/** DAT-03 · the Preview panel of Data Studio: format, schema and the first records (100, fewer for a wide file). */
import type { ReactNode } from 'react';
import { displayType } from './types.ts';
import { engineDiagnostic, previewLimit, previewRows, PREVIEW_ROWS, type Column, type FileFormat, type ImportedTable } from './logic.ts';
import { DiagnosticList, NoFile, ResultTable, useOncePerImport, type DownloadSource, type StudioPanel, type StudioPanelProps } from './studio.tsx';
import { downloadName, ENGINE_FORMATS, EXPORT_ROW_CAP, exportInput } from './export.ts';
import { DELIMITER_NAMES } from './csv.ts';

function Item({ label, children, wide = false }: { label: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={`kv-item${wide ? ' kv-wide' : ''}`}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const plural = (n: number, word: string) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

function FormatDetails({ format, table }: { format: FileFormat; table: ImportedTable }) {
  return (
    <dl className="kv-grid studio-format-grid">
      <Item label="Format">{format.kind}</Item>
      <Item label="Records">{table.rowCount.toLocaleString('en-US')}</Item>
      <Item label="Columns">{table.columns.length.toLocaleString('en-US')}</Item>
      {format.kind === 'CSV' ? (
        <>
          <Item label="Delimiter">
            {DELIMITER_NAMES[format.delimiter]} <code>{format.delimiter === '\t' ? '\\t' : format.delimiter}</code>
          </Item>
          <Item label="Quote">
            double quote <code>{format.quote}</code>
          </Item>
          <Item label="Byte order mark">{format.bom ? 'UTF-8 BOM (removed)' : 'None'}</Item>
        </>
      ) : null}
      {format.kind === 'JSON' ? <Item label="Shape">{format.shape === 'array' ? 'Array of objects' : 'One object per line'}</Item> : null}
      {format.kind === 'Parquet' ? (
        <>
          <Item label="Row groups">
            {plural(format.rowGroups.length, 'group')}
            {format.rowGroups.length > 0 ? ` (rows: ${format.rowGroups.map((n) => n.toLocaleString('en-US')).join(', ')})` : ''}
          </Item>
          <Item label="Compression" wide={typeof format.compression !== 'string'}>
            {typeof format.compression === 'string' ? (
              format.compression
            ) : (
              <ol className="studio-codecs">
                {format.compression.map((leaves, g) => (
                  <li key={g}>
                    Group {g + 1}:{' '}
                    {Object.entries(leaves)
                      .map(([leaf, codec]) => `${leaf} ${codec}`)
                      .join(', ')}
                  </li>
                ))}
              </ol>
            )}
          </Item>
          <Item label="Written by" wide>
            {format.created_by ?? 'Not recorded'}
          </Item>
          <Item label="Key/value metadata" wide>
            {Object.keys(format.metadata).length === 0 ? (
              'None'
            ) : (
              <ul className="studio-metadata">
                {Object.entries(format.metadata).map(([key, value]) => (
                  <li key={key}>
                    <code>{key}</code>: {value.length > 300 ? `${value.slice(0, 300)}… (${value.length.toLocaleString('en-US')} characters)` : value}
                  </li>
                ))}
              </ul>
            )}
          </Item>
        </>
      ) : null}
    </dl>
  );
}

/**
 * The type cell. A CSV column with more than one allowed type gets a picker (issue #55): choosing
 * re-imports the file with that type for every panel; the inferred type is marked and restores it.
 */
function TypeCell({ column, retype }: { column: Column; retype: StudioPanelProps['retype'] }) {
  const current = displayType(column.type);
  const choices = column.choices ?? [];
  if (choices.length < 2) return <td className="mono">{current}</td>;
  return (
    <td className="mono">
      <select
        className="text-input studio-type-select mono"
        aria-label={`Type of ${column.name}`}
        value={current}
        disabled={!retype}
        onChange={(e) => retype?.(column.name, e.target.value)}
      >
        {choices.map((type) => (
          <option key={type} value={type}>
            {type === column.inferred ? `${type} (inferred)` : type}
          </option>
        ))}
      </select>
      {current !== column.inferred ? <span className="studio-type-changed"> set by hand</span> : null}
    </td>
  );
}

/** The schema with its type pickers. The Convert tab (DAT-04) shows the same one before a download. */
export function SchemaTable({ table, retype }: { table: ImportedTable; retype: StudioPanelProps['retype'] }) {
  return (
    <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Schema">
      <table className="studio-table studio-schema">
        <caption>Schema{table.declared ? ' (declared by the file)' : ' (inferred from every record)'}</caption>
        <thead>
          <tr>
            <th scope="col" className="studio-rownum">
              #
            </th>
            <th scope="col">Column</th>
            <th scope="col">Type</th>
            {table.declared ? <th scope="col">Required</th> : null}
          </tr>
        </thead>
        <tbody>
          {table.columns.map((c, i) => (
            <tr key={i}>
              <td className="studio-rownum">{i + 1}</td>
              <td className="dv-text">{c.name}</td>
              <TypeCell column={c} retype={retype} />
              {table.declared ? <td>{c.required ? 'Yes' : 'No'}</td> : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PreviewPanel(props: StudioPanelProps) {
  const { table, engine } = props;
  const sample = useOncePerImport(props, (engine, t) => previewRows(engine, t));
  if (!table) return <NoFile phase={props.phase} purpose="see its format, schema and first records" />;
  // A file with more than 100 columns shows fewer records, so the page stays quick (PREVIEW_CELLS).
  const limit = previewLimit(table.columns.length);
  const narrowed = limit < PREVIEW_ROWS && table.rowCount > limit;
  const download: DownloadSource | undefined =
    engine && table.rowCount <= EXPORT_ROW_CAP
      ? {
          scope: `Save all ${plural(table.rowCount, 'record')} as`,
          formats: ENGINE_FORMATS,
          fileName: (format) => downloadName(table.file.name, '', format),
          build: (format, signal) => exportInput(engine, table, format, { signal }),
        }
      : undefined;
  return (
    <div className="studio-preview">
      <h2 className="panel-title">File</h2>
      <FormatDetails format={table.format} table={table} />
      <h2 className="panel-title">Schema</h2>
      <SchemaTable table={table} retype={props.retype} />
      {table.format.kind === 'CSV' ? (
        <p className="muted-copy">CSV types are inferred from every record. If one is wrong, pick another type for that column: every tab uses it.</p>
      ) : null}
      <h2 className="panel-title">First records</h2>
      {sample.error ? <DiagnosticList diagnostics={[engineDiagnostic(sample.error, 'Reading the preview')]} /> : null}
      {sample.loading ? <p className="muted-copy">Reading the first records…</p> : null}
      {sample.value && narrowed ? (
        <p className="result-note" data-field="preview-narrowed">
          This file has {table.columns.length.toLocaleString('en-US')} columns, so the preview shows its first {plural(sample.value.length, 'record')} instead of{' '}
          {PREVIEW_ROWS}, to keep the page quick. The other tabs and the downloads use all {plural(table.rowCount, 'record')}.
        </p>
      ) : null}
      {sample.value ? (
        <ResultTable
          columns={table.columns.map((c) => c.name)}
          types={table.columns.map((c) => displayType(c.type))}
          valueTypes={table.columns.map((c) => c.type)}
          rows={sample.value}
          download={download}
          caption={
            table.rowCount > sample.value.length
              ? `First ${sample.value.length.toLocaleString('en-US')} of ${table.rowCount.toLocaleString('en-US')} records`
              : `All ${table.rowCount.toLocaleString('en-US')} ${table.rowCount === 1 ? 'record' : 'records'}`
          }
        />
      ) : null}
    </div>
  );
}

export const previewPanel: StudioPanel = { id: 'DAT-03', label: 'Preview', Component: PreviewPanel };
