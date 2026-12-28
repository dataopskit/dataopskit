import type { ReactNode } from 'react';

export interface SampleBadgeProps {
  /** True while the tool holds its built-in sample. Work it out from what is on screen, so an edit or an undo is enough. */
  show: boolean;
  children?: ReactNode;
}

/** Marks a built-in sample, so nobody takes it for their own data. Plain text, not a live region: the result is what gets announced. */
export function SampleBadge({ show, children = 'Sample data' }: SampleBadgeProps) {
  return show ? <span className="sample-badge" data-field="sample-badge">{children}</span> : null;
}

/** A field label with the badge beside it. The badge stays out of the label, so the field keeps its name. */
export function LabelRow({ sample, children }: { sample: boolean; children: ReactNode }) {
  return (
    <div className="label-row">
      {children}
      <SampleBadge show={sample} />
    </div>
  );
}
