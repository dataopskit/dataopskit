// "Verify local-only" (#129): fills the readout inside the tool page's "How to verify" disclosure
// from the browser's own Resource Timing record. Vanilla TS, text only (no innerHTML), and it makes
// no request of its own. Without JavaScript the readout stays hidden and the written steps remain.
import { classifyResources, groupSummary, headline, type ResourceEntry } from '../lib/local-only.ts';

export function initLocalOnlyCheck(): void {
  const root = document.querySelector<HTMLElement>('[data-local-check]');
  const disclosure = root?.closest('details');
  if (!root || !disclosure || typeof performance === 'undefined') return;

  const line = root.querySelector<HTMLElement>('[data-local-headline]')!;
  const externalList = root.querySelector<HTMLUListElement>('[data-local-external]')!;
  const filesSummary = root.querySelector<HTMLElement>('[data-local-files-summary]')!;
  const groups = root.querySelector<HTMLElement>('[data-local-groups]')!;
  const truncated = root.querySelector<HTMLElement>('[data-local-truncated]')!;

  // The default buffer keeps 250 entries; a Data Studio page with its chunks can come close.
  performance.setResourceTimingBufferSize?.(2000);
  performance.addEventListener?.('resourcetimingbufferfull', () => {
    truncated.hidden = false;
  });

  const entries: ResourceEntry[] = performance.getEntriesByType('resource').map((e) => ({ name: e.name }));
  let pending = false;

  const render = () => {
    pending = false;
    const report = classifyResources(entries, location.origin);
    line.textContent = headline(report);
    root.dataset.external = String(report.externalCount);

    externalList.replaceChildren(
      ...report.external.map(({ origin, count }) => {
        const li = document.createElement('li');
        li.textContent = `${origin}: ${count}`;
        return li;
      }),
    );
    externalList.hidden = report.external.length === 0;

    const summary = groupSummary(report);
    filesSummary.textContent = summary ? `Show the files (${summary})` : 'No files recorded yet';
    groups.replaceChildren(
      ...report.sameOrigin.map((group) => {
        const block = document.createElement('div');
        const title = document.createElement('p');
        title.className = 'local-check-group';
        title.textContent = `${group.label} (${group.paths.length})`;
        const list = document.createElement('ul');
        list.className = 'local-check-paths mono';
        for (const path of group.paths) {
          const li = document.createElement('li');
          li.textContent = path;
          list.append(li);
        }
        block.append(title, list);
        return block;
      }),
    );
  };

  const schedule = () => {
    if (pending || !disclosure.open) return;
    pending = true;
    requestAnimationFrame(render);
  };

  // Keep counting after load (lazy chunks, workers' scripts), and refresh the readout while it is open.
  if (typeof PerformanceObserver !== 'undefined') {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) entries.push({ name: e.name });
      schedule();
    }).observe({ type: 'resource' });
  }
  disclosure.addEventListener('toggle', schedule);

  root.hidden = false;
  schedule();
}
