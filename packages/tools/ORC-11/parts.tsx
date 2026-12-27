/** Small pieces the analyzer and the manifest comparison (#70) share. */
import { useState, type ReactNode } from 'react';
import type { Diagnostic } from '@dataopskit/core';
import { DiagnosticText } from '@dataopskit/ui';

const MIB = 1024 * 1024;
const PAGE = 50;

/** A file read into this tab. */
export interface Loaded {
  name: string;
  size: number;
  text: string;
}

export const n = (v: number) => v.toLocaleString('en-US');
export const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : bytes < MIB ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / MIB).toFixed(1)} MiB`);

export function Diagnostics({ items, alert }: { items: Diagnostic[]; alert?: boolean }) {
  if (!items.length) return null;
  return (
    <div className="diagnostic-list" role={alert ? 'alert' : undefined} data-field="diagnostics">
      {items.map((d, i) => (
        <p key={`${d.code}-${i}`} className={`diagnostic diagnostic-${d.level}`} data-code={d.code}>
          <DiagnosticText code={d.code} message={d.message} level={d.level} />
        </p>
      ))}
    </div>
  );
}

/** A table that shows PAGE rows, then more on request. */
export function Paged<T>({ rows, render, label, head }: { rows: T[]; render: (row: T, i: number) => ReactNode; label: string; head: ReactNode }) {
  const [shown, setShown] = useState(PAGE);
  return (
    <>
      <div className="orc11-table-wrap" role="region" aria-label={label} tabIndex={0}>
        <table className="orc11-table">
          <caption className="visually-hidden">{label}</caption>
          <thead>{head}</thead>
          <tbody>{rows.slice(0, shown).map(render)}</tbody>
        </table>
      </div>
      {rows.length > shown && (
        <div className="button-row">
          <button type="button" className="btn btn-subtle" onClick={() => setShown(shown + PAGE * 4)}>
            Show more ({n(rows.length - shown)} not shown)
          </button>
        </div>
      )}
    </>
  );
}

export function Kpi({ label, value, sub, field, children }: { label: string; value: ReactNode; sub?: ReactNode; field?: string; children?: ReactNode }) {
  return (
    <div className="kpi-card">
      <p className="kpi-label">{label}</p>
      <p className="kpi-value" data-field={field}>
        {value}
      </p>
      {sub !== undefined && <p className="kpi-sub">{sub}</p>}
      {children}
    </div>
  );
}
