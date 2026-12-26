/**
 * What's new folds older entries behind native <details> (pages/changelog.astro). A link to one
 * entry, /changelog/#<id>, must still show it. Chrome opens a closed <details> around a linked
 * element by itself; this does the same in browsers that don't, on load and when the hash changes.
 * It only opens folds and scrolls: it reads the id from the address and builds nothing from it.
 */
function revealLinkedEntry(): void {
  const id = window.location.hash.slice(1);
  if (!id) return;
  let target: HTMLElement | null;
  try {
    target = document.getElementById(decodeURIComponent(id));
  } catch {
    return;
  }
  if (!target) return;
  let opened = false;
  for (let fold = target.closest('details'); fold; fold = fold.parentElement?.closest('details') ?? null) {
    if (!fold.open) {
      fold.open = true;
      opened = true;
    }
  }
  // Only when a fold had to open here: the browser already scrolled to an entry that was showing.
  if (opened) target.scrollIntoView();
}

revealLinkedEntry();
window.addEventListener('hashchange', revealLinkedEntry);
