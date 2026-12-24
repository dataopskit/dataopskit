/** Crawlers fetch a static PNG from public/og/. Neither it nor its alt text contains visitor input. */
export interface PreviewImage {
  file: string;
  alt: string;
}

const defaultImage: PreviewImage = {
  file: 'default.png',
  alt: 'DataOpsKit: local-first tools for data analysts and engineers. Your input never leaves your machine.',
};

/** Resolve at build time. Only a local filename can override the default. */
export function previewMetadata(site: URL, image: PreviewImage = defaultImage) {
  if (!/^[a-z0-9-]+\.png$/.test(image.file) || !image.alt.trim()) {
    throw new Error('Expected a PNG filename in public/og/ and non-empty preview alt text.');
  }
  return {
    url: new URL(`/og/${image.file}`, site).toString(),
    width: 1200,
    height: 630,
    alt: image.alt,
  };
}
