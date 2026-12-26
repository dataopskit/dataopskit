/** DAT-03 · the Preview panel of Data Studio: format, schema and the first records (100, fewer for a wide file). */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { displayType } from './types.ts';
import { engineDiagnostic, previewLimit, previewRows, PREVIEW_ROWS, type Column, type FileFormat, type ImportedTable } from './logic.ts';
import { buildSchemaPage } from './schema-view.ts';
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

/**
 * Preserves filter, page, and (for Undo) focus across the brief unmount/remount while `retype`
 * re-reads the same file. Consumed once by the `SchemaTable` in the visible panel.
 */
interface PendingRetypeState {
  fileKey: string;
  query: string;
  page: number;
  undoneColumn: string | null;
}
let pendingRetype: PendingRetypeState | null = null;

/** The schema with its type pickers. The Convert tab (DAT-04) shows the same one before a download. */
export function SchemaTable({ table, retype }: { table: ImportedTable; retype: StudioPanelProps['retype'] }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const afterId = useId();
  const afterRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const changedListRef = useRef<HTMLUListElement>(null);
  const fileKey = `${table.file.name}:${table.file.size}:${table.columns.length}`;

  const view = buildSchemaPage(table.columns, query, page);
  const changedKey = view.changed.map((c) => c.column.name).join('\0');

  useEffect(() => {
    const saved = pendingRetype;
    if (!saved) {
      setQuery('');
      setPage(0);
      return;
    }
    if (saved.fileKey !== fileKey) {
      pendingRetype = null;
      setQuery('');
      setPage(0);
      return;
    }
    // Only the visible panel's SchemaTable consumes the saved state (Preview may be mounted but hidden).
    if (!sectionRef.current || sectionRef.current.closest('[hidden]')) return;
    pendingRetype = null;
    setQuery(saved.query);
    setPage(saved.page);
    if (saved.undoneColumn && !view.changed.some((c) => c.column.name === saved.undoneColumn)) {
      const nextUndo = changedListRef.current?.querySelector<HTMLButtonElement>('.studio-schema-undo');
      if (nextUndo) nextUndo.focus();
      else searchRef.current?.focus();
    }
  }, [table, fileKey, changedKey]);

  const handleRetype: StudioPanelProps['retype'] = retype
    ? (column, type) => {
        pendingRetype = { fileKey, query, page, undoneColumn: null };
        retype(column, type);
      }
    : undefined;
  const caption = `Schema${table.declared ? ' (declared by the file)' : ' (inferred from every record)'}`;

  if (!view.wide) {
    return (
      <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Schema">
        <table className="studio-table studio-schema">
          <caption>{caption}</caption>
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
            {view.rows.map((item) => (
              <tr key={item.index}>
                <td className="studio-rownum">{item.index}</td>
                <td className="dv-text">{item.column.name}</td>
                <TypeCell column={item.column} retype={handleRetype} />
                {table.declared ? <td>{item.column.required ? 'Yes' : 'No'}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div ref={sectionRef} className="studio-schema-section">
      <div className="studio-schema-skip-row">
        <a
          className="studio-schema-skip"
          href={`#${afterId}`}
          onClick={(e) => {
            e.preventDefault();
            afterRef.current?.focus();
          }}
        >
          Skip schema ({view.totalColumns.toLocaleString('en-US')} columns)
        </a>
      </div>

      {view.changed.length > 0 ? (
        <div className="studio-schema-changed" role="region" aria-label="Changed column types">
          <p className="studio-schema-changed-title">
            Changed types ({view.changed.length.toLocaleString('en-US')})
          </p>
          <ul ref={changedListRef} className="studio-schema-changed-list">
            {view.changed.map((item) => (
              <li key={item.column.name} className="studio-schema-changed-item">
                <span className="mono">
                  {item.column.name}: {item.column.inferred} → {item.currentType}
                </span>
                <button
                  type="button"
                  className="btn btn-subtle studio-schema-undo"
                  aria-label={`Undo type change for ${item.column.name}`}
                  aria-disabled={!retype || undefined}
                  onClick={() => {
                    if (!retype) return;
                    pendingRetype = { fileKey, query, page, undoneColumn: item.column.name };
                    retype(item.column.name, item.column.inferred!);
                  }}
                >
                  Undo
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="studio-schema-toolbar">
        <label className="studio-schema-filter">
          <span className="field-label">Find column</span>
          <input
            ref={searchRef}
            type="search"
            className="text-input studio-schema-search"
            placeholder="Filter by column name…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(0);
            }}
          />
        </label>
        <p className="field-hint studio-schema-summary" aria-live="polite">
          {view.matchCount === 0
            ? `No columns match “${query.trim()}”.`
            : query.trim()
              ? `Showing ${view.start.toLocaleString('en-US')}–${view.end.toLocaleString('en-US')} of ${view.matchCount.toLocaleString('en-US')} matching ${view.matchCount === 1 ? 'column' : 'columns'} (${view.totalColumns.toLocaleString('en-US')} total).`
              : `Showing ${view.start.toLocaleString('en-US')}–${view.end.toLocaleString('en-US')} of ${view.totalColumns.toLocaleString('en-US')} columns.`}
        </p>
      </div>

      {view.rows.length > 0 ? (
        <div className="studio-table-wrap" tabIndex={0} role="region" aria-label="Schema">
          <table className="studio-table studio-schema">
            <caption>{caption}</caption>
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
              {view.rows.map((item) => (
                <tr key={item.index}>
                  <td className="studio-rownum">{item.index}</td>
                  <td className="dv-text">{item.column.name}</td>
                  <TypeCell column={item.column} retype={handleRetype} />
                  {table.declared ? <td>{item.column.required ? 'Yes' : 'No'}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {view.pageCount > 1 ? (
        <div className="studio-schema-pager">
          <button
            type="button"
            className="btn btn-subtle"
            aria-disabled={view.page === 0 || undefined}
            onClick={() => {
              if (view.page > 0) setPage((p) => Math.max(0, p - 1));
            }}
          >
            Previous
          </button>
          <span className="field-hint">
            Page {(view.page + 1).toLocaleString('en-US')} of {view.pageCount.toLocaleString('en-US')}
          </span>
          <button
            type="button"
            className="btn btn-subtle"
            aria-disabled={view.page >= view.pageCount - 1 || undefined}
            onClick={() => {
              if (view.page < view.pageCount - 1) setPage((p) => Math.min(view.pageCount - 1, p + 1));
            }}
          >
            Next
          </button>
        </div>
      ) : null}

      <div id={afterId} ref={afterRef} tabIndex={-1} className="studio-schema-end" />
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
