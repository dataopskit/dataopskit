/**
 * Stylesheets for a tool mounted in place on the home page (issue #62). They are passed as URLs
 * (`import x from '...css?url'`), not CSS imports: Astro would add an imported stylesheet to the
 * home page itself. Same-origin links, allowed by style-src 'self'.
 */

function addStylesheet(href: string, what: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.addEventListener('load', () => resolve(), { once: true });
    link.addEventListener(
      'error',
      () => {
        link.remove();
        reject(new Error(`The ${what} styles could not load.`));
      },
      { once: true },
    );
    document.head.append(link);
  });
}

/**
 * Returns a loader that adds `hrefs` once. Every mount waits for the same load, so a second open
 * never renders before the styles arrive; a failed load lets a later open try again.
 */
export function stylesheetLoader(hrefs: readonly string[], what: string): () => Promise<void> {
  let styles: Promise<void> | null = null;
  return () =>
    (styles ??= Promise.all(hrefs.map((href) => addStylesheet(href, what))).then(
      () => undefined,
      (error: unknown) => {
        styles = null;
        throw error;
      },
    ));
}
