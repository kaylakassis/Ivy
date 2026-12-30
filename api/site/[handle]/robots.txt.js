// GET /site/:handle/robots.txt - per-site robots file. Points crawlers
// at the sitemap and allows everything by default. Owners can extend
// this later via a future "robots.txt override" field; for v1 every
// published site gets a wide-open allow.
//
// A site whose pages are not served (unpublished, private, the owner's
// account deleted, or archived because the subscription lapsed) disallows
// everything and points at no sitemap, using the same rules as the pages
// (loadCrawlableSite in api/_lib/publicSite.js). The allow comes back on
// republish / resubscribe.
import { loadCrawlableSite } from '../../_lib/publicSite.js';
import { publicReadsExceeded } from '../../_lib/publicPace.js';
import { hostShowsWorkspace } from '../../_lib/customDomains.js';

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.statusCode = 405;
    return res.end('Method Not Allowed');
  }
  if (publicReadsExceeded(req, res, 'site-robots')) return undefined;
  const { handle } = req.query;
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'joinivy.ai';
  let live = true;
  try {
    const site = await loadCrawlableSite(typeof handle === 'string' ? handle : '');
    // On a connected domain, another business's site is not there at all
    // (api/_lib/customDomains.js), so there is nothing to crawl.
    live = site.kind === 'ok' && await hostShowsWorkspace(req, site.workspaceId);
  } catch { /* unknown state: keep the default allow */ }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  if (!live) {
    res.setHeader('Cache-Control', 'no-store');
    return res.end('User-agent: *\nDisallow: /\n');
  }
  const body = `User-agent: *
Allow: /

Sitemap: https://${host}/site/${encodeURIComponent(String(handle).toLowerCase())}/sitemap.xml
`;
  res.setHeader('Cache-Control', 'public, s-maxage=3600, stale-while-revalidate=86400');
  return res.end(body);
}
