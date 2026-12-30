// GET /site/:handle - server-rendered HTML for the published site's
// home page. Routed here by vercel.json so crawlers + social cards see
// the title/meta tags + body content before any JS executes.
//
// The React SPA (built into dist/) mounts on top of this HTML once the
// browser parses our injected <script>. Anything in <div id="root">
// gets replaced by React on render - that's fine, the static markup is
// only there for crawlers and for the millisecond before JS runs.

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
    // Public SSR is a common cold-instance first-hit (crawler / social
    // card / first visitor). Wake the DB before the schema probe so a
    // Neon autosuspend doesn't 500 the page. Memoized per instance.
    await warmupDbOnce();
    await ensureSchemaApplied();
    const { handle } = req.query;
    // Stripe Checkout returns here with ?order=success|cancel.
    const order = typeof req.query.order === 'string' ? req.query.order : null;
    const result = await loadPublicSite({ handle, slug: '' });
    if (await guardVisit(req, res, result.kind === 'ok' ? result.workspaceId : missKey(handle), { html: true })) return;
    if (result.kind !== 'ok') return notFound(res, handle);
    // A connected domain shows its own business and no other.
    if (!(await hostShowsWorkspace(req, result.workspaceId))) return notFound(res, handle);
    const access = await loadWorkspaceAccess(result.workspaceId);
    if (!access.active && !access.everActive) return notFound(res, handle);
    if (!access.active) return archived(res, access);
    // Honor owner-configured 301 redirects before rendering.
    const hit = matchRedirect(result.site.redirects, '');
    if (hit) return redirect(res, hit, handle);

    const host = req.headers['x-forwarded-host'] || req.headers.host || '';
    const html = renderSiteHtml({
      site: result.site,
      page: result.page,
      nav:  result.nav,
      handle: result.site.handle,
      currentSlug: '',
      host,
      order,
    });

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    // Edge cache for 5 min, serve stale up to a day while revalidating.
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

function notFound(res, handle) {
  res.statusCode = 404;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.end(`<!doctype html><html><head><title>Site not found</title><meta name="robots" content="noindex"/></head><body><h1>Site not found</h1><p>No published site for "${escapeHtml(handle || '')}".</p></body></html>`);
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

// Owner-configured redirects: array of { from, to }. Match the
// requested slug against from; redirect to `to` if found. Slug-only
// (no querystring matching) for v1.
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
