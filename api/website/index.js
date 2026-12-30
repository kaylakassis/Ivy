// /api/website
//   GET  → current user's website row (creates if missing)
//   PUT  → upsert (partial) the website row; rejects duplicate handle
//
// New schema fields surfaced here:
//   • pages       - array of page objects (multi-page sites)
//   • customCss   - CSS from the old code editor; read-only now, an owner
//                   can only clear it (see the PUT below)
//   • fontPair    - preset id overriding the template's font choice
//
// `sections` (legacy single-page) and `pages` (multi-page) coexist for
// backward compat. If `pages` is empty, the renderer treats `sections`
// as the home page. New sites populate `pages` from day 1.

import { sql } from '../_lib/db.js';
import { requireUser } from '../_lib/auth.js';
import { ensureActiveWorkspace } from '../_lib/workspaceGate.js';
import { readBody } from '../_lib/body.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../_lib/json.js';
import { requireSameOrigin } from "../_lib/security.js";
import { removeProjectDomain } from '../_lib/vercelDomains.js';
import { checkCustomDomainForWorkspace, isReservedDomain, normalizeCustomDomain } from '../_lib/customDomains.js';
import { sanitizeSiteLinks } from '../_lib/siteLinkSafety.js';
import { serializeWebsite as serialize } from '../_lib/websiteSerialize.js';
import { internalRedirectTarget } from '../_lib/publicSite.js';
import { addressNameRefusal } from '../_lib/ivyAddress.js';

// Normalize a domain for change-detection: lowercase, strip scheme,
// trailing slashes/dots. Mirrors api/_lib/publicSite.js host handling.
function normDomain(d) {
  return String(d || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/[/.]+$/, '');
}

const ALLOWED_TEMPLATES = new Set([
  'clean', 'warm', 'bold',
  'studio', 'wellness', 'editorial', 'mono', 'sunset', 'forest',
  'brutalist', 'retro', 'art_deco', 'japanese_minimal', 'dark_premium',
]);
const ALLOWED_FONT_PAIRS = new Set([
  'fraunces_inter', 'space_inter', 'fraunces_fraunces',
  'inter_inter', 'playfair_lato', 'dm_serif_dm_sans',
  'bodoni_montserrat', 'cormorant_open', 'archivo_archivo',
  'abril_lato', 'ibm_ibm', 'oswald_lora', 'spectral_jost',
  'marcellus_nunito', 'bebas_inter',
]);
const HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const SLUG_RE   = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

async function getOrCreate(workspaceId) {
  const found = await sql`SELECT * FROM websites WHERE workspace_id = ${workspaceId}`;
  if (found.rows.length > 0) return found.rows[0];
  const created = await sql`
    INSERT INTO websites (workspace_id) VALUES (${workspaceId}) RETURNING *
  `;
  return created.rows[0];
}

// Validate + sanitize a single page object. Rejects entries that don't
// match the shape so we don't persist arbitrary JSON.
function sanitizePopup(p) {
  if (!p || typeof p !== 'object') return null;
  return {
    enabled:  !!p.enabled,
    headline: p.headline ? String(p.headline).slice(0, 120) : '',
    sub:      p.sub      ? String(p.sub).slice(0, 280) : '',
    cta:      p.cta      ? String(p.cta).slice(0, 60) : '',
    ctaLink:  p.ctaLink  ? String(p.ctaLink).slice(0, 500) : '',
  };
}

function sanitizeStickyCta(p) {
  if (!p || typeof p !== 'object') return null;
  return {
    enabled:  !!p.enabled,
    text:     p.text ? String(p.text).slice(0, 120) : '',
    link:     p.link ? String(p.link).slice(0, 500) : '',
    position: p.position === 'top' ? 'top' : 'bottom',
  };
}

// Sections that were added by pasting code (custom_html, code_snippet).
// Ivy no longer offers them: the library hides them, Ivy's tools refuse
// them, and this guard refuses NEW ones on save. A site that already has
// one keeps saving (and rendering) it exactly as before, matched by id
// across the draft, the live copy and a scheduled copy.
const LEGACY_CODE_TYPES = new Set(['custom_html', 'code_snippet']);
const CODE_SECTION_REFUSED = 'Code sections can no longer be added. Pick a section from the library instead.';

function codeSectionIds(...lists) {
  const ids = new Set();
  const walk = (node, depth = 0) => {
    if (!node || depth > 6) return;
    if (Array.isArray(node)) { for (const x of node) walk(x, depth + 1); return; }
    if (typeof node !== 'object') return;
    if (LEGACY_CODE_TYPES.has(node.type) && node.id != null) ids.add(String(node.id));
    if (Array.isArray(node.sections)) walk(node.sections, depth + 1);
  };
  for (const l of lists) walk(l);
  return ids;
}

// Throws when `incoming` (pages or a sections list) carries a code
// section whose id is not already stored on this website.
function refuseNewCodeSections(incoming, row) {
  const known = codeSectionIds(row?.pages, row?.sections, row?.published_pages, row?.published_sections, row?.scheduled_pages);
  for (const id of codeSectionIds(incoming)) {
    if (!known.has(id)) throw new Error(CODE_SECTION_REFUSED);
  }
}

function sanitizePage(p, idx) {
  if (!p || typeof p !== 'object') throw new Error(`Page ${idx + 1} could not be read. Reload and try again.`);
  const id = String(p.id || '').slice(0, 64) || `p_${Date.now().toString(36)}_${idx}`;
  // Empty slug is the home page; otherwise must match SLUG_RE.
  const slug = p.slug === '' ? '' : String(p.slug || '').toLowerCase().slice(0, 40);
  if (slug !== '' && !SLUG_RE.test(slug)) throw new Error(`The page "${String(p.title || `number ${idx + 1}`).slice(0, 40)}" needs a simpler name. Rename it using letters or numbers.`);
  const title = String(p.title || 'Untitled').slice(0, 120);
  const sections = Array.isArray(p.sections) ? p.sections : [];
  const out = { id, slug, title, sections, inNav: p.inNav !== false };
  // Per-page SEO overrides - all optional. We only persist the fields
  // when they're set so the page JSON stays compact for older sites.
  if (p.metaTitle)       out.metaTitle       = String(p.metaTitle).slice(0, 200);
  if (p.metaDescription) out.metaDescription = String(p.metaDescription).slice(0, 400);
  if (p.ogImage)         out.ogImage         = String(p.ogImage).slice(0, 1000);
  return out;
}

export default async function handler(req, res) {
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const workspaceId = await ensureActiveWorkspace(user, req, res);
    if (!workspaceId) return;
    if (req.method === 'GET') {
      try {
        const row = await getOrCreate(workspaceId);
        return ok(res, { website: serialize(row) });
      } catch (e) {
        console.error('[website GET] failed (returning null):', e.message);
        // Returning null (not 500) lets the editor render its empty state
        // so the user can at least see the website tab instead of a
        // crashed page.
        return ok(res, { website: null });
      }
    }

    if (req.method === 'PUT') {
      const body = await readBody(req);
      const patch = {};
      // The stored row, so new code sections can be told from existing ones.
      const existing = ('sections' in body || 'pages' in body || 'scheduledPages' in body)
        ? await getOrCreate(workspaceId) : null;
      try {
        if ('sections' in body && Array.isArray(body.sections)) refuseNewCodeSections(body.sections, existing);
        if ('pages' in body && Array.isArray(body.pages)) refuseNewCodeSections(body.pages, existing);
        if ('scheduledPages' in body && Array.isArray(body.scheduledPages)) refuseNewCodeSections(body.scheduledPages, existing);
      } catch (e) {
        return badRequest(res, e.message);
      }

      if ('handle' in body) {
        const h = body.handle == null ? null : String(body.handle).toLowerCase().trim();
        if (h !== null && !HANDLE_RE.test(h)) {
          return badRequest(res, 'Your site address can use lowercase letters, numbers and hyphens, up to 40 characters.');
        }
        patch.handle = h;
      }
      if ('businessName' in body) patch.businessName = body.businessName ? String(body.businessName).slice(0, 120) : null;
      if ('template' in body) {
        if (!ALLOWED_TEMPLATES.has(body.template)) return badRequest(res, 'Unknown template');
        patch.template = body.template;
      }
      if ('fontPair' in body) {
        if (body.fontPair == null) patch.fontPair = null;
        else if (!ALLOWED_FONT_PAIRS.has(body.fontPair)) {
          return badRequest(res, 'Unknown font pair');
        } else {
          patch.fontPair = body.fontPair;
        }
      }
      // Custom CSS can no longer be saved, only cleared (an empty value).
      // The editor stopped offering it, but this endpoint still took it,
      // and CSS can restyle a form on Ivy's own domain into something it
      // is not. Anything else sent here is ignored, not refused: the
      // editor (and older app builds) send the whole site on every save,
      // including the styling they loaded. What old sites already have is
      // still served in a reduced form (api/_lib/siteCss.js).
      if ('customCss' in body && body.customCss === '') patch.customCss = '';
      if ('sections' in body) {
        if (!Array.isArray(body.sections)) return badRequest(res, 'sections must be an array');
        patch.sections = sanitizeSiteLinks(body.sections);
      }
      if ('pages' in body) {
        if (!Array.isArray(body.pages)) return badRequest(res, 'pages must be an array');
        if (body.pages.length > 50) return badRequest(res, 'Up to 50 pages per site');
        try {
          patch.pages = sanitizeSiteLinks(body.pages.map(sanitizePage));
          // Slug uniqueness across pages.
          const slugs = patch.pages.map((p) => p.slug);
          if (new Set(slugs).size !== slugs.length) {
            return badRequest(res, 'Two of your pages have the same name. Rename one of them.');
          }
        } catch (e) {
          return badRequest(res, e.message);
        }
      }
      if ('customDomain' in body) {
        if (body.customDomain) {
          // The editor sends the whole site on every save. A domain that
          // is already the stored one is not being claimed again, so it is
          // not checked again: a save of unrelated edits must not start
          // failing because someone else has since verified that domain.
          const stored = await sql`SELECT custom_domain FROM websites WHERE workspace_id = ${workspaceId}`;
          const storedDomain = normDomain(stored.rows[0]?.custom_domain);
          const typed = normalizeCustomDomain(body.customDomain);
          if (typed && storedDomain && typed === storedDomain) {
            patch.customDomain = storedDomain;
          } else {
            const chk = await checkCustomDomainForWorkspace(body.customDomain, workspaceId);
            if (chk.error) return badRequest(res, chk.error);
            patch.customDomain = chk.domain;
          }
        } else {
          patch.customDomain = null;
        }
      }
      if ('launched' in body) patch.launched = !!body.launched;
      // Site-level SEO defaults. Empty strings clear the override
      // (the renderer falls back to derived values from the hero/about).
      if ('seoTitle' in body)       patch.seoTitle       = body.seoTitle       == null ? null : String(body.seoTitle).slice(0, 200);
      if ('seoDescription' in body) patch.seoDescription = body.seoDescription == null ? null : String(body.seoDescription).slice(0, 400);
      if ('seoOgImage' in body)     patch.seoOgImage     = body.seoOgImage     == null ? null : String(body.seoOgImage).slice(0, 1000);
      if ('faviconUrl' in body)     patch.faviconUrl     = body.faviconUrl     == null ? null : String(body.faviconUrl).slice(0, 1000);
      // Block-D fields. Arrays are stored as JSONB; null/empty clears.
      if ('redirects' in body) {
        if (!Array.isArray(body.redirects)) return badRequest(res, 'redirects must be an array');
        if (body.redirects.length > 100) return badRequest(res, 'Up to 100 redirects per site');
        // A rule sends a visitor to a page of this same site and nowhere
        // else (internalRedirectTarget); one that names another website is
        // not kept.
        patch.redirects = body.redirects
          .filter((r) => r && typeof r === 'object' && r.from && internalRedirectTarget(String(r.to || '')))
          .map((r) => ({ from: String(r.from).slice(0, 200), to: internalRedirectTarget(String(r.to)) }));
      }
      if ('formDestinations' in body) {
        if (!Array.isArray(body.formDestinations)) return badRequest(res, 'formDestinations must be an array');
        if (body.formDestinations.length > 50) return badRequest(res, 'Up to 50 form destinations');
        patch.formDestinations = body.formDestinations
          .filter((d) => d && typeof d === 'object' && d.formId && d.type)
          .map((d) => {
            const type = ['email', 'webhook'].includes(d.type) ? d.type : 'email';
            const cfg = d.config && typeof d.config === 'object' && !Array.isArray(d.config) ? d.config : {};
            // Only the one setting each kind uses, and only as text: `to`
            // was stored as given, so a list of addresses turned one form
            // into a mail-out. Half-typed text is kept (this saves as the
            // owner types); the form only ever delivers to a single valid
            // address (api/website/form-submission.js).
            const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
            return {
              formId: String(d.formId).slice(0, 64),
              type,
              config: type === 'webhook' ? { url: text(cfg.url, 2000) } : { to: text(cfg.to, 254) },
            };
          });
      }
      if ('exitIntentPopup' in body) patch.exitIntentPopup = body.exitIntentPopup === null ? null : sanitizePopup(body.exitIntentPopup);
      if ('stickyCta' in body)       patch.stickyCta       = body.stickyCta       === null ? null : sanitizeSiteLinks(sanitizeStickyCta(body.stickyCta));
      if ('scheduledPublishAt' in body) {
        const v = body.scheduledPublishAt;
        patch.scheduledPublishAt = v ? new Date(v) : null;
      }
      if ('scheduledPages' in body) {
        if (body.scheduledPages === null) patch.scheduledPages = null;
        else if (!Array.isArray(body.scheduledPages)) return badRequest(res, 'scheduledPages must be an array');
        else patch.scheduledPages = sanitizeSiteLinks(body.scheduledPages.map(sanitizePage));
      }
      if ('visibility' in body) {
        if (!['public', 'private', 'only_me'].includes(body.visibility)) {
          return badRequest(res, 'visibility must be public / private / only_me');
        }
        patch.visibility = body.visibility;
      }

      if (patch.handle) {
        const clash = await sql`
          SELECT id FROM websites
          WHERE handle = ${patch.handle} AND workspace_id <> ${workspaceId}
        `;
        if (clash.rows.length > 0) return badRequest(res, 'That site address is taken. Try another one.');
        // One name, one business: also not another business's booking-page
        // name, and not one of Ivy's own pages (api/_lib/ivyAddress.js).
        const refusal = await addressNameRefusal(patch.handle, workspaceId);
        if (refusal) return badRequest(res, refusal);
      }

      // Ensure a row exists, then apply patch.
      await getOrCreate(workspaceId);

      // Custom-domain lifecycle: when the owner sets / changes / clears the
      // domain, force re-verification (reset domain_status) and detach the
      // OLD domain from the Vercel project so it doesn't orphan (and can be
      // reused). Best-effort - never block the save on Vercel.
      let domainChanged = false;
      if ('customDomain' in body) {
        const cur = await sql`SELECT custom_domain, domain_status FROM websites WHERE workspace_id = ${workspaceId}`;
        const oldDomain = normDomain(cur.rows[0]?.custom_domain);
        const newDomain = normDomain(patch.customDomain);
        domainChanged = oldDomain !== newDomain;
        // Only a domain THIS workspace verified gets detached from the
        // hosting project. A typed-but-never-verified value (which could be
        // anyone's domain, or our own) is simply forgotten.
        if (domainChanged && oldDomain && cur.rows[0]?.domain_status === 'verified' && !isReservedDomain(oldDomain)) {
          await removeProjectDomain(oldDomain).catch(() => {});
        }
      }

      // JSONB gotcha: JSON.stringify(null) is the STRING 'null', which casts
      // to jsonb null (not SQL NULL) - COALESCE would select it and WIPE the
      // column on any PUT that omitted the field. Every jsonb column below is
      // therefore keyed on field presence in the body; `jp` maps an absent or
      // null value to SQL NULL.
      const jp = (v) => (v === undefined || v === null ? null : JSON.stringify(v));
      const updated = await sql`
        UPDATE websites SET
          handle             = COALESCE(${patch.handle ?? null},         handle),
          business_name      = COALESCE(${patch.businessName ?? null},   business_name),
          template           = COALESCE(${patch.template ?? null},       template),
          font_pair          = CASE WHEN ${'fontPair' in body}
            THEN ${patch.fontPair ?? null} ELSE font_pair END,
          custom_css         = COALESCE(${patch.customCss ?? null},      custom_css),
          sections           = CASE WHEN ${'sections' in body}
            THEN COALESCE(${jp(patch.sections)}::jsonb, sections) ELSE sections END,
          pages              = CASE WHEN ${'pages' in body}
            THEN COALESCE(${jp(patch.pages)}::jsonb, pages) ELSE pages END,
          custom_domain      = CASE WHEN ${'customDomain' in body}
            THEN ${patch.customDomain ?? null} ELSE custom_domain END,
          domain_status      = CASE WHEN ${domainChanged}
            THEN NULL ELSE domain_status END,
          launched           = COALESCE(${patch.launched ?? null},       launched),
          visibility         = COALESCE(${patch.visibility ?? null},     visibility),
          seo_title          = COALESCE(${patch.seoTitle ?? null},       seo_title),
          seo_description    = COALESCE(${patch.seoDescription ?? null}, seo_description),
          seo_og_image       = COALESCE(${patch.seoOgImage ?? null},     seo_og_image),
          favicon_url        = COALESCE(${patch.faviconUrl ?? null},     favicon_url),
          redirects          = CASE WHEN ${'redirects' in body}
            THEN COALESCE(${jp(patch.redirects)}::jsonb, redirects) ELSE redirects END,
          form_destinations  = CASE WHEN ${'formDestinations' in body}
            THEN COALESCE(${jp(patch.formDestinations)}::jsonb, form_destinations) ELSE form_destinations END,
          exit_intent_popup  = CASE WHEN ${'exitIntentPopup' in body}
            THEN ${jp(patch.exitIntentPopup)}::jsonb ELSE exit_intent_popup END,
          sticky_cta         = CASE WHEN ${'stickyCta' in body}
            THEN ${jp(patch.stickyCta)}::jsonb ELSE sticky_cta END,
          scheduled_publish_at = CASE WHEN ${'scheduledPublishAt' in body}
            THEN ${patch.scheduledPublishAt ?? null}::timestamptz ELSE scheduled_publish_at END,
          scheduled_pages    = CASE WHEN ${'scheduledPages' in body}
            THEN ${JSON.stringify(patch.scheduledPages ?? null)}::jsonb ELSE scheduled_pages END,
          updated_at         = NOW()
        WHERE workspace_id = ${workspaceId}
        RETURNING *
      `;
      return ok(res, { website: serialize(updated.rows[0]) });
    }

    return methodNotAllowed(res, ['GET', 'PUT']);
  } catch (err) {
    return serverError(res, err);
  }
}
