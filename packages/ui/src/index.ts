// @dataopskit/ui (#53): small React pieces several tools share. copy.ts and select-all.ts have no
// React, so a plain page script can import them by subpath. Styles are in
// apps/site/src/styles/global.css (.code-box, .copy-control, .copy-button, .diagnostic-code, .field-error, .live-status, .stale-notice, .result-cue, .label-row, .sample-badge, .run-shortcut).
export { CodeBlock, type CodeBlockProps } from './code-block.tsx';
export { DiagnosticText, type DiagnosticTextProps } from './diagnostic.tsx';
export { CopyButton, CopyIcon, COPIED_MS, type CopyButtonProps } from './copy-button.tsx';
export { copyText, COPY_MESSAGES, type CopyOutcome } from './copy.ts';
export { isSelectAll, keepSelectAllInside, selectContents, type KeyLike } from './select-all.ts';
export {
  FieldError,
  LiveStatus,
  StaleNotice,
  STALE_MESSAGE,
  type FieldErrorProps,
  type FieldProblem,
  type LiveStatusProps,
  type StaleNoticeProps,
} from './live.tsx';
export { LabelRow, SampleBadge, type SampleBadgeProps } from './sample-badge.tsx';
export { isApple, RunShortcut } from './run-shortcut.tsx';
export { ResultCue, useResultCue, type ResultCueInput, type ResultCueState } from './result-cue.tsx';
export { FilePicker, useFileDrop, type FilePickerProps, type FileDropOptions } from './file-picker.tsx';
