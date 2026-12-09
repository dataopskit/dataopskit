// `@vitejs/plugin-react` serves this as a virtual module: React Refresh's preamble under `astro dev`,
// an empty module in builds (#32). The package sits under @astrojs/react, so TypeScript can't see
// its own declaration from here.
declare module '@vitejs/plugin-react/preamble' {}
