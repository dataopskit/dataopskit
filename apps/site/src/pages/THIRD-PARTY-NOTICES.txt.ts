import type { APIRoute } from 'astro';
import {
  collectThirdPartyNotices,
  formatThirdPartyNoticesText,
} from '../lib/third-party-notices.ts';

export const GET: APIRoute = () => {
  const report = collectThirdPartyNotices();
  return new Response(formatThirdPartyNoticesText(report), {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
};
