// Browser-only fixture for the shared control. Never included in the site.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { FilePicker, useFileDrop, type FileDropOptions } from '@dataopskit/ui';

function Example({ mode }: { mode: FileDropOptions['mode'] }) {
  const [selection, setSelection] = useState<File[]>([]);
  const [message, setMessage] = useState('');
  const [count, setCount] = useState(0);
  const options: FileDropOptions = {
    ...(mode === 'folder'
      ? { mode, onFolders: (roots: FileSystemDirectoryEntry[]) => setMessage(roots[0]!.fullPath) }
      : { mode }),
    onFiles(files) {
      setCount(n => n + 1);
      setMessage('');
      setSelection(files);
    },
    onReject: setMessage,
  };
  const { dropProps } = useFileDrop(options);
  return (
    <section {...dropProps} data-count={count}>
      <FilePicker {...options} label={mode!} selection={selection} hint="Local files only." />
      <div role="alert">{message}</div>
    </section>
  );
}
createRoot(document.getElementById('root')!).render(
  <>
    <Example mode="single" />
    <Example mode="multiple" />
    <Example mode="folder" />
    <Example mode="files-and-folder" />
  </>,
);
