/**
 * The one file this route builds: the Quick-Open list at /_astro/quick-open.<hash>.json
 * (lib/quick-open-catalog.ts). The route takes no other address.
 */
import type { APIRoute, GetStaticPaths } from 'astro';
import { liveCatalogFile } from '../../lib/quick-open-catalog.ts';

export const getStaticPaths = (() => {
  const [, assets, file] = liveCatalogFile().path.split('/');
  return [{ params: { assets: assets!, catalog: file!.replace(/\.json$/, '') } }];
}) satisfies GetStaticPaths;

export const GET: APIRoute = () =>
  new Response(liveCatalogFile().body, { headers: { 'Content-Type': 'application/json; charset=utf-8' } });
