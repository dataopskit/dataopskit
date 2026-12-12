/** Static PNG in public/og/, paired with the text describing that image. */
export interface PreviewImage {
  file: string;
  alt: string;
}

const defaultImage: PreviewImage = {
  file: 'default.png',
  alt: 'DataOpsKit: local-first tools for data and platform engineers. Your input never leaves your machine.',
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
