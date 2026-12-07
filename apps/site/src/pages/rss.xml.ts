import type { APIRoute } from 'astro';
import { releaseFeed, releaseNotes } from '../lib/release-notes.ts';

export const GET: APIRoute = ({ site }) => new Response(
  releaseFeed(releaseNotes, site ?? new URL('https://dataopskit.com')),
  { headers: { 'Content-Type': 'application/rss+xml; charset=utf-8' } },
);
