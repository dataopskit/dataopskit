import { useEffect, useId, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { LabelRow } from './sample-badge.tsx';

type FileInfo = Pick<File, 'name' | 'size'>;

export type FileDropOptions = {
  disabled?: boolean;
  onFiles: (files: File[]) => void;
  onReject: (message: string) => void;
} & (
  | { mode?: 'single' | 'multiple' | 'files-and-folder' }
  | { mode: 'folder'; onFolders: (roots: FileSystemDirectoryEntry[]) => void }
);

export type FilePickerProps = FileDropOptions & {
  label: string;
  accept?: string;
  hint?: string;
  /** Supply only accepted metadata. Clearing or replacing a file belongs to the tool. */
  selection?: readonly FileInfo[];
  /** Make this the page's main button while a file is what the tool needs next. Off by default: the run button is. */
  primary?: boolean;
  /** Extra buttons shown beside the file button(s), such as Try a sample. */
  actions?: ReactNode;
  /** The open file is the tool's built-in sample. */
  sample?: boolean;
};

function isFileDrag(data: DataTransfer) {
  return data.types.includes('Files') || data.files.length > 0;
}

// Capture entries synchronously. The browser protects the drag store after the event.
// The caller owns traversal, limits and cancellation, and can retain metadata alone.
function receiveDrop(data: DataTransfer, options: FileDropOptions) {
  const items = Array.from(data.items).filter(item => item.kind === 'file');
  const entries = items.map(item => item.webkitGetAsEntry?.());
  if (options.mode === 'folder') {
    const roots = entries.filter((entry): entry is FileSystemDirectoryEntry => !!entry?.isDirectory);
    if (!roots.length || roots.length !== items.length) {
      return options.onReject('Drop a folder here or use Choose folder.');
    }
    return options.onFolders(roots);
  }

  if (entries.some(entry => entry?.isDirectory)) {
    return options.onReject(options.mode === 'files-and-folder'
      ? 'Drop individual files here. To open a folder, use Choose folder.'
      : 'Drop files here, without folders.');
  }
  const files = Array.from(data.files);
  if (!files.length) return options.onReject('Could not read the drop. Use the file button instead.');
  if (files.length > 1 && (options.mode ?? 'single') === 'single') {
    return options.onReject('Choose or drop one file at a time.');
  }
  options.onFiles(files);
}

/** Extend the drop target to a surrounding panel when it also accepts files. */
export function useFileDrop(options: FileDropOptions) {
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    // A miss must not navigate away from the current work. Keep text drops native.
    const prevent = (e: globalThis.DragEvent) => {
      if (e.dataTransfer && isFileDrag(e.dataTransfer)) e.preventDefault();
    };
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', prevent);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', prevent);
    };
  }, []);

  const dropProps = {
    onDragOver(e: DragEvent<HTMLElement>) {
      if (!isFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = options.disabled ? 'none' : 'copy';
      setDragging(!options.disabled);
    },
    onDragLeave(e: DragEvent<HTMLElement>) {
      if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDragging(false);
    },
    onDrop(e: DragEvent<HTMLElement>) {
      setDragging(false);
      if (e.defaultPrevented || !isFileDrag(e.dataTransfer)) return;
      e.preventDefault();
      if (!options.disabled) receiveDrop(e.dataTransfer, options);
    },
  };
  return { dragging, dropProps };
}

function size(bytes: number) {
  if (bytes < 1024) return bytes + (bytes === 1 ? ' byte' : ' bytes');
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / 1024 ** 2).toFixed(1) + ' MiB';
}

export function FilePicker(props: FilePickerProps) {
  const { label, accept, hint, selection = [], mode = 'single', disabled, primary, actions, sample = false, onFiles } = props;
  const id = useId();
  const files = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const { dragging, dropProps } = useFileDrop(props);
  const choose = mode === 'single' ? 'Choose a file' : 'Choose files';
  const main = primary ? 'btn btn-primary' : 'btn';
  const drop = mode === 'folder' ? 'a folder' : mode === 'single' ? 'a file' : 'files';

  function picked(input: HTMLInputElement) {
    const list = Array.from(input.files ?? []);
    input.value = ''; // Allow another attempt with the same file after a rejection.
    if (list.length && !disabled) onFiles(list);
  }

  return (
    <div className="file-picker" role="group" aria-labelledby={id} data-dragging={dragging} {...dropProps}>
      <LabelRow sample={sample}>
        <span className="field-label" id={id}>{label}</span>
      </LabelRow>
      <div className="button-row">
        {mode !== 'folder' && (
          <>
            <button type="button" className={main} aria-disabled={disabled || undefined} aria-label={choose + ' for ' + label}
              aria-describedby={id + '-hint'} onClick={() => { if (!disabled) files.current?.click(); }}>{choose}</button>
            <input hidden type="file" ref={files} aria-label={label} accept={accept} multiple={mode !== 'single'}
              disabled={disabled} onChange={e => picked(e.currentTarget)} />
          </>
        )}
        {(mode === 'folder' || mode === 'files-and-folder') && (
          <>
            <button type="button" className={mode === 'folder' ? main : 'btn'} aria-disabled={disabled || undefined}
              aria-label={'Choose folder for ' + label} aria-describedby={id + '-hint'}
              onClick={() => { if (!disabled) folder.current?.click(); }}>Choose folder</button>
            <input hidden type="file" ref={folder} aria-label={label + ' folder'} multiple {...{ webkitdirectory: '' }}
              disabled={disabled} onChange={e => picked(e.currentTarget)} />
          </>
        )}
        {actions}
      </div>
      <p className="field-hint" id={id + '-hint'}>Drop {drop} here. {hint}</p>
      <div role="status" aria-atomic="true" className="file-picker-selection">
        {selection.length === 1 && <><bdi>{selection[0]!.name}</bdi> · {size(selection[0]!.size)}</>}
        {selection.length > 1 && <>{selection.length} files · {size(selection.reduce((sum, f) => sum + f.size, 0))}</>}
      </div>
    </div>
  );
}
