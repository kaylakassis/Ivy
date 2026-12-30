// GET /site/:handle/:slug - server-rendered HTML for a sub-page of a
// multi-page published site. Same logic as the home-page route, just
// with a non-empty slug. See api/site/[handle].js for the why.

import { warmupDbOnce } from '../../_lib/db.js';
import { ensureSchemaApplied } from '../../_lib/ensureSchema.js';
import { loadPublicSite, internalRedirectTarget } from '../../_lib/publicSite.js';
import { renderSiteHtml } from '../../_lib/siteHtml.js';
import { loadWorkspaceAccess, renderArchivedHtml } from '../../_lib/businessAccess.js';
import { guardVisit, missKey } from '../../_lib/activityWatch.js';
import { hostShowsWorkspace } from '../../_lib/customDomains.js';

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    res.statusCode = 405;
    return res.end('Method Not Allowed');
  }
  try {
    // See index.js — wake the DB once per cold instance before the
    // schema probe so a public sub-page render doesn't 500 on autosuspend.
    await warmupDbOnce();
    await ensureSchemaApplied();
    const { handle, slug } = req.query;
    // Reserved sub-paths (sitemap.xml, robots.txt) have their own
    // routes - Vercel will match the more specific file first, but
    // guard anyway in case the rewrite order changes.
    if (slug === 'sitemap.xml' || slug === 'robots.txt') {
      res.statusCode = 404;
      return res.end('Not Found');
    }

    const result = await loadPublicSite({ handle, slug });
    // Counted once per site name, whichever page was asked for.
    if (await guardVisit(req, res, result.workspaceId || missKey(handle), { html: true })) return;
    if (result.kind !== 'ok') return notFound(res, handle, slug);
    // A connected domain shows its own business and no other.
    if (!(await hostShowsWorkspace(req, result.workspaceId))) return notFound(res, handle, slug);
    const access = await loadWorkspaceAccess(result.workspaceId);
    if (!access.active && !access.everActive) return notFound(res, handle, slug);
    if (!access.active) return archived(res, access);
    // 301 redirect if the owner has a rule for this slug.
    const hit = matchRedirect(result.site.redirects, slug || '');
    if (hit) return redirect(res, hit, handle);

    const host = req.headers['x-forwarded-host'] || req.headers.host || '';
    const html = renderSiteHtml({
      site: result.site,
      page: result.page,
      nav:  result.nav,
      handle: result.site.handle,
      currentSlug: slug || '',
      host,
    });

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=86400');
    return res.end(html);
  } catch (err) {
    return serverError(res, err);
  }
}


// Subscription lapsed: a static, noindex "no longer on Ivy" page. Not
// cached at the edge so a resubscribe brings the site back right away.
function archived(res, access) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  return res.end(renderArchivedHtml({ businessName: access.businessName }));
}

function notFound(res, handle, slug) {
  res.statusCode = 404;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.end(`<!doctype html><html><head><title>Page not found</title><meta name="robots" content="noindex"/></head><body><h1>Page not found</h1><p>No page "${escapeHtml(slug || '')}" on site "${escapeHtml(handle || '')}".</p></body></html>`);
}

function serverError(res, err) {
  console.error('[site SSR] error:', err);
  res.statusCode = 500;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.end('<!doctype html><html><head><title>Site error</title></head><body><h1>Something went wrong</h1></body></html>');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function matchRedirect(rules, currentSlug) {
  if (!Array.isArray(rules)) return null;
  const slug = String(currentSlug || '').toLowerCase();
  for (const r of rules) {
    if (!r || !r.from || !r.to) continue;
    // Only ever to a page of this same site (older rules could name any
    // web address; those are no longer followed).
    const to = internalRedirectTarget(r.to);
    if (to && String(r.from).toLowerCase() === slug) return to;
  }
  return null;
}

function redirect(res, target, handle) {
  // matchRedirect only returns a path inside the site.
  const url = `/site/${handle}${target}`;
  res.statusCode = 301;
  res.setHeader('Location', url);
  return res.end();
}
