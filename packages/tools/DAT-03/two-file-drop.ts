/**
 * Pure drop-routing rules for two-file tools (DAT-07 Data Diff and DAT-18 Join Checker).
 * Kept pure (no DOM) so every edge case is unit-tested in Vitest.
 */

export type DropSide = 'left' | 'right';
export type DropTarget = DropSide | 'zone';

export interface DroppedFileMeta {
  name: string;
  size: number;
}

export type TwoFileDropDecision =
  | {
      ok: true;
      /** Assignments to load, in order (1 or 2 entries). */
      assignments: Array<{ side: DropSide; index: number; replaced: string }>;
      /** Announcement describing what happened (especially when replacing an existing file). */
      notice: string;
    }
  | {
      ok: false;
      code: 'TOO_MANY_FILES' | 'UNSUPPORTED_FILE' | 'BOTH_SIDES_FILLED';
      message: string;
    };

const ACCEPTED_EXT = /\.(parquet|csv|tsv|txt|json|ndjson|jsonl)$/i;

export function isAcceptedTabularFile(name: string): boolean {
  return ACCEPTED_EXT.test(name.trim());
}

/**
 * Decides how a drop of `files` onto `target` (`left`, `right`, or the outer `zone`) should be
 * applied given the currently loaded file names on each side. Never silently replaces a chosen file.
 */
export function planTwoFileDrop(
  files: readonly DroppedFileMeta[],
  target: DropTarget,
  current: { left: string; right: string },
): TwoFileDropDecision | null {
  if (files.length === 0) return null;

  if (files.length > 2) {
    return {
      ok: false,
      code: 'TOO_MANY_FILES',
      message: `Dropped ${files.length} files. Drop one file onto Left or Right, or two files together to fill Left, then Right.`,
    };
  }

  const unsupported = files.find((f) => !isAcceptedTabularFile(f.name));
  if (unsupported) {
    return {
      ok: false,
      code: 'UNSUPPORTED_FILE',
      message: `"${unsupported.name}" is not a supported file type. Drop Parquet, CSV, TSV, or JSON/NDJSON files.`,
    };
  }

  if (files.length === 2) {
    const [first, second] = files as [DroppedFileMeta, DroppedFileMeta];
    const leftReplaced = current.left;
    const rightReplaced = current.right;
    let notice: string;
    if (leftReplaced && rightReplaced) {
      notice = `Replaced Left (${leftReplaced}) with ${first.name} and Right (${rightReplaced}) with ${second.name}.`;
    } else if (leftReplaced) {
      notice = `Replaced Left (${leftReplaced}) with ${first.name} and loaded ${second.name} into Right.`;
    } else if (rightReplaced) {
      notice = `Loaded ${first.name} into Left and replaced Right (${rightReplaced}) with ${second.name}.`;
    } else {
      notice = `Loaded ${first.name} into Left and ${second.name} into Right.`;
    }
    return {
      ok: true,
      assignments: [
        { side: 'left', index: 0, replaced: leftReplaced },
        { side: 'right', index: 1, replaced: rightReplaced },
      ],
      notice,
    };
  }

  const file = files[0]!;
  if (target === 'zone') {
    if (!current.left) {
      return {
        ok: true,
        assignments: [{ side: 'left', index: 0, replaced: '' }],
        notice: '',
      };
    }
    if (!current.right) {
      return {
        ok: true,
        assignments: [{ side: 'right', index: 0, replaced: '' }],
        notice: '',
      };
    }
    return {
      ok: false,
      code: 'BOTH_SIDES_FILLED',
      message: `Both sides already have files (${current.left} and ${current.right}). Drop directly onto Left or Right to replace one.`,
    };
  }

  const existing = current[target];
  const label = target === 'left' ? 'Left' : 'Right';
  return {
    ok: true,
    assignments: [{ side: target, index: 0, replaced: existing }],
    notice: existing ? `Replaced ${label} (${existing}) with ${file.name}.` : '',
  };
}
