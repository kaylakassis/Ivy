// Shared loader for the public-facing site read.
//
// Both the JSON endpoint (api/website/public/[handle].js, used by the
// SPA fallback) and the SSR HTML endpoint (api/site/[handle]/index.js)
// call loadPublicSite() so the resolution rules - visibility filter,
// page fallback, nav build - stay in sync.
//
// Two ways to identify the site:
//   • handle  - the platform URL joinivy.ai/site/:handle
//   • host    - the owner's VERIFIED custom domain (e.g. rivers.com).
//               Used when a request arrives at the custom domain itself.

import { sql } from './db.js';
import { safeLegacyCss } from './siteCss.js';
import { publicPolicy } from './cancellationPolicy.js';
import { loadWorkspaceAccess } from './businessAccess.js';

// Normalize a hostname for comparison: lowercase, strip trailing dot.
// Returns the bare + www variants so we match a stored custom_domain
// regardless of which form the owner saved and which the visitor used.
function hostVariants(host) {
  const h = String(host || '').toLowerCase().trim().replace(/\.+$/, '');
  if (!h) return [];
  const bare = h.replace(/^www\./, '');
  return Array.from(new Set([h, bare, `www.${bare}`]));
}

// Where an owner's "old page" rule may send a visitor: a page of the same
// site, written as a path ("/" or "/pricing"). A rule used to accept any
// web address, which made every site name on Ivy's own domain a link that
// could land on a stranger's website. Returns the path, or null for
// anything else (another site, "//host", a backslash, spaces).
export function internalRedirectTarget(to) {
  if (typeof to !== 'string') return null;
  const t = to.trim();
  if (!t || t.length > 500) return null;
  if (!/^\/(?![/\\])[^\s\\]*$/.test(t)) return null;
  if (/[\u0000-\u001f\u007f]/.test(t)) return null;
  return t;
}

// Result shape:
//   { kind: 'not_found' }
//   | { kind: 'ok', workspaceId, site, page, nav, raw }
//
// `workspaceId` lets callers run the subscription gate
// (api/_lib/businessAccess.js) and serve the archived page instead.
//
// `raw` is the original row, so the SSR layer can pull seo_*/favicon_url
// without re-fetching.
export async function loadPublicSite({ handle, slug, host }) {
  const requestedSlug = typeof slug === 'string' ? slug.toLowerCase() : '';

  let rows;
  if (handle && typeof handle === 'string') {
    ({ rows } = await sql`
      SELECT w2.workspace_id, handle, business_name, template,
             COALESCE(published_sections, sections) AS sections,
             COALESCE(published_pages, pages)       AS pages,
             custom_css, font_pair, published_at, visibility, custom_domain,
             seo_title, seo_description, seo_og_image, favicon_url,
             redirects, exit_intent_popup, sticky_cta
      FROM websites w2
        -- Deleted accounts' sites go dark: account deletion is a SOFT
        -- delete (users.deleted_at), so without this gate the website
        -- kept serving forever.
        JOIN workspaces ws ON ws.id = w2.workspace_id
        JOIN users u ON u.id = ws.owner_id AND u.deleted_at IS NULL
      WHERE w2.handle = ${handle.toLowerCase()}
        AND w2.published_at IS NOT NULL
        AND w2.visibility != 'only_me'
      ORDER BY w2.published_at DESC
      LIMIT 1
    `);
  } else if (host && typeof host === 'string') {
    const variants = hostVariants(host);
    if (variants.length === 0) return { kind: 'not_found' };
    ({ rows } = await sql`
      SELECT w2.workspace_id, handle, business_name, template,
             COALESCE(published_sections, sections) AS sections,
             COALESCE(published_pages, pages)       AS pages,
             custom_css, font_pair, published_at, visibility, custom_domain,
             seo_title, seo_description, seo_og_image, favicon_url,
             redirects, exit_intent_popup, sticky_cta
      FROM websites w2
        JOIN workspaces ws ON ws.id = w2.workspace_id
        JOIN users u ON u.id = ws.owner_id AND u.deleted_at IS NULL
      WHERE lower(w2.custom_domain) = ANY(${variants})
        AND w2.domain_status = 'verified'
        AND w2.published_at IS NOT NULL
        AND w2.visibility != 'only_me'
      -- Older rows may hold the bare and www forms on two different sites:
      -- the one holding the exact host the visitor typed wins, never an
      -- arbitrary row.
      ORDER BY (lower(w2.custom_domain) = ${variants[0]}) DESC, w2.published_at ASC
      LIMIT 1
    `);
  } else {
    return { kind: 'not_found' };
  }
  if (rows.length === 0) return { kind: 'not_found' };

  const r = rows[0];
  const pages = Array.isArray(r.pages) ? r.pages : [];

  let pageSections;
  let pageTitle = null;
  let foundPage = null;
  let pageMeta = {};
  if (pages.length > 0) {
    foundPage = pages.find((p) => p.slug === requestedSlug) || null;
    if (!foundPage && requestedSlug !== '') return { kind: 'not_found' };
    if (!foundPage) foundPage = pages.find((p) => p.slug === '') || pages[0];
    pageSections = foundPage.sections || [];
    pageTitle = foundPage.title || null;
    pageMeta = {
      metaTitle:       foundPage.metaTitle || null,
      metaDescription: foundPage.metaDescription || null,
      ogImage:         foundPage.ogImage || null,
    };
  } else {
    if (requestedSlug !== '') return { kind: 'not_found' };
    pageSections = r.sections || [];
  }

  const nav = pages
    .filter((p) => p.inNav !== false)
    .map((p) => ({ slug: p.slug, title: p.title }));

  // The business's booking page has its own name (calendar_settings.slug),
  // which need not be the website's handle: the site suggests a handle from
  // the business name, while the booking page was named at sign-up. Every
  // "book" link on the site goes to this name, never to /book/<handle>.
  let bookingSlug = null;
  try {
    const cs = await sql`SELECT slug FROM calendar_settings WHERE workspace_id = ${r.workspace_id} LIMIT 1`;
    bookingSlug = cs.rows[0]?.slug || null;
  } catch (err) {
    console.error('[publicSite] booking page name skipped:', err.message);
  }

  // The owner's cancellation policy, always the latest version, for the
  // "Cancellation policy" section and the optional footer link. Plain
  // text; every renderer escapes it.
  let cancellationPolicy = null;
  try {
    const pol = await publicPolicy(r.workspace_id);
    if (pol) {
      cancellationPolicy = {
        text: pol.text, version: pol.version, updatedAt: pol.updatedAt,
        showInSiteFooter: !!pol.showInSiteFooter,
        policyUrl: bookingSlug ? `/book/${bookingSlug}/policy` : null,
      };
    }
  } catch (err) {
    console.error('[publicSite] cancellation policy skipped:', err.message);
  }

  return {
    kind: 'ok',
    raw: r,
    workspaceId: r.workspace_id,
    site: {
      handle:       r.handle,
      bookingSlug,
      businessName: r.business_name,
      template:     r.template,
      // Old code-era styling, minus what could mislead a visitor (siteCss.js).
      customCss:    safeLegacyCss(r.custom_css),
      fontPair:     r.font_pair || null,
      publishedAt:  r.published_at,
      seoTitle:        r.seo_title || null,
      seoDescription:  r.seo_description || null,
      seoOgImage:      r.seo_og_image || null,
      faviconUrl:      r.favicon_url || null,
      redirects:       Array.isArray(r.redirects) ? r.redirects : [],
      exitIntentPopup: r.exit_intent_popup || null,
      stickyCta:       r.sticky_cta || null,
      cancellationPolicy,
    },
    page: {
      slug: foundPage ? foundPage.slug : '',
      title: pageTitle,
      sections: pageSections,
      ...pageMeta,
    },
    nav,
  };
}

// For the crawler files (api/site/[handle]/sitemap.xml.js and robots.txt.js):
// the SAME visibility rules as the pages themselves, so a crawler is never
// pointed at a site whose pages 404 or show the archived card.
//   { kind: 'not_found' }  - no published, visible site, or the owner's
//                            account is deleted (the pages 404)
//   { kind: 'archived' }   - subscription lapsed (the pages show the
//                            archived, noindex card)
//   { kind: 'ok', row }    - live; row has handle, pages, updated_at,
//                            published_at
export async function loadCrawlableSite(handle) {
  if (!handle || typeof handle !== 'string') return { kind: 'not_found' };
  const { rows } = await sql`
    SELECT w2.workspace_id, w2.handle, COALESCE(w2.published_pages, w2.pages) AS pages,
           w2.updated_at, w2.published_at
      FROM websites w2
      JOIN workspaces ws ON ws.id = w2.workspace_id
      JOIN users u ON u.id = ws.owner_id AND u.deleted_at IS NULL
     WHERE w2.handle = ${handle.toLowerCase()}
       AND w2.published_at IS NOT NULL
       AND w2.visibility != 'only_me'
     ORDER BY w2.published_at DESC
     LIMIT 1
  `;
  if (rows.length === 0) return { kind: 'not_found' };
  const access = await loadWorkspaceAccess(rows[0].workspace_id);
  if (!access.active) return { kind: 'archived', workspaceId: rows[0].workspace_id };
  return { kind: 'ok', row: rows[0], workspaceId: rows[0].workspace_id };
}
