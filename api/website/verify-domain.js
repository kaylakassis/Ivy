// POST /api/website/verify-domain
//
// Resolves the owner's custom_domain via DNS and checks two records:
// the CNAME that points the domain at our platform, and a TXT record
// carrying this site's own token. On success the row's domain_status
// flips to 'verified' and Vercel routes traffic for the domain to the
// same SSR endpoints used for /site/:handle.
//
// The TXT record is the proof of ownership. Every Ivy site shares one
// CNAME target, so "the domain points at Ivy" says nothing about WHICH
// business it belongs to: without the token, whoever typed a domain
// first was served on it the moment its owner pointed it at Ivy.
//
// Owners get the host/CNAME to set + a "Verify now" button in the
// Editor. They're free to call this as often as they want; we
// rate-limit to keep the lookups bounded.

import { sql } from '../_lib/db.js';
import { requireUser } from '../_lib/auth.js';
import { ensureActiveWorkspace } from '../_lib/workspaceGate.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../_lib/json.js';
import { requireSameOrigin } from '../_lib/security.js';
import { enforce } from '../_lib/rate-limit.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';
import { addProjectDomain, getDomainConfig } from '../_lib/vercelDomains.js';
import { isReservedDomain, domainHeldByOtherWorkspace, domainProofRecord } from '../_lib/customDomains.js';
import dns from 'node:dns/promises';

// The platform-level CNAME owners point their domain at. Owners type
// "rivers.com" → CNAME rivers.com → cname.joinivy.ai. Set via env so
// staging + prod can differ.
const TARGET_CNAME = process.env.WEBSITE_CNAME_TARGET || 'cname.joinivy.ai';

// Trim trailing dots and lowercase everything so the comparison is
// deterministic regardless of how the resolver returns the record.
function norm(s) {
  return String(s || '').trim().toLowerCase().replace(/\.+$/, '');
}

export default async function handler(req, res) {
  if (!requireSameOrigin(req, res)) return;
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  try {
    await ensureSchemaApplied();
    const user = await requireUser(req, res);
    if (!user) return;
    // 10 lookups per minute per user - DNS is cheap but external.
    if (await enforce(req, res, [{ key: `verify-domain:${user.id}`, max: 10, windowSeconds: 60 }])) return;
    const workspaceId = await ensureActiveWorkspace(user, req, res);
    if (!workspaceId) return;
    const row = await sql`SELECT id, custom_domain, domain_status, domain_verify_token FROM websites WHERE workspace_id = ${workspaceId}`;
    if (row.rows.length === 0 || !row.rows[0].custom_domain) {
      return badRequest(res, 'Set a custom domain first.');
    }
    const domain = norm(row.rows[0].custom_domain);
    // A shared CNAME target means DNS alone cannot tell one Ivy site from
    // another. The domain must not be ours and must not already belong to
    // a different workspace, whatever DNS says.
    if (isReservedDomain(domain)) return badRequest(res, 'That domain cannot be connected to a site.');
    if (await domainHeldByOtherWorkspace(domain, workspaceId)) {
      return badRequest(res, 'That domain is already connected to another site on Ivy.');
    }
    // A site verified before the token was asked for keeps its domain for
    // as long as the domain still points here. (The status is cleared
    // whenever the domain is changed, so "verified" is always about this
    // domain.) Everyone else has to show the token.
    const alreadyVerified = row.rows[0].domain_status === 'verified';
    const proof = domainProofRecord(domain, row.rows[0].domain_verify_token);
    let status = 'failed';
    let detail = '';
    let proved = false;
    try {
      // Match either CNAME or an A-record that aliases to the same host.
      // Prefer CNAME - it's the path we tell owners to use.
      const cnames = await dns.resolveCname(domain).catch(() => []);
      if (cnames.some((c) => norm(c) === norm(TARGET_CNAME))) {
        status = 'verified';
      } else if (cnames.length > 0) {
        status = 'dns_pending';
        detail = `CNAME points to ${cnames.join(', ')} - expected ${TARGET_CNAME}.`;
      } else {
        // No CNAME records at all → owner probably hasn't added it yet.
        status = 'unverified';
        detail = `No CNAME record found for ${domain}. Add a CNAME pointing to ${TARGET_CNAME} and try again.`;
      }
      if (proof) {
        const txt = await dns.resolveTxt(proof.name).catch(() => []);
        // A TXT value can arrive split into chunks; join them first.
        proved = (Array.isArray(txt) ? txt : []).some((chunks) => (Array.isArray(chunks) ? chunks.join('') : String(chunks || '')).trim() === proof.value);
      }
      if (status === 'verified' && !proved && !alreadyVerified) {
        status = 'dns_pending';
        detail = proof
          ? `Your domain points to Ivy. One more step shows that it is yours: add a TXT record named ${proof.name} with the value ${proof.value}, then check again.`
          : 'Your domain points to Ivy, but it could not be confirmed as yours. Try again in a moment.';
      }
    } catch (e) {
      status = 'failed';
      detail = e.message || 'DNS lookup failed';
    }
    // DNS is correct → attach the domain to Vercel so it actually serves,
    // then ask Vercel whether TLS is live yet so we can tell the owner the
    // real state (DNS-verified is not the same as reachable-with-SSL).
    let live = null;
    if (status === 'verified') {
      const prov = await addProjectDomain(domain);
      if (prov.configured && prov.ok === false) {
        // Keep the DNS verdict (DNS IS verified), but flag that attaching
        // the domain on our side hit a snag.
        detail = `DNS verified. Finishing domain setup is taking a moment (${prov.reason}). Your site will be live here shortly.`;
      } else if (prov.configured) {
        const cfg = await getDomainConfig(domain);
        live = cfg.live;
        if (live === true) {
          detail = 'Live - SSL active. Your site is reachable on this domain.';
        } else if (live === false) {
          detail = 'Your domain is verified. The secure certificate is being issued now. This usually takes a minute or two.';
        }
      }
    }
    try {
      // Only for the domain that was checked: if it was changed while the
      // lookups ran, this verdict is about the old one.
      await sql`UPDATE websites SET domain_status = ${status}, updated_at = NOW()
                 WHERE id = ${row.rows[0].id} AND custom_domain = ${row.rows[0].custom_domain}`;
    } catch (e) {
      // Two sites verifying the same domain at the same moment: the
      // database lets one through (idx_websites_verified_domain_unique).
      if (/idx_websites_verified_domain_unique/.test(String(e?.message || ''))) {
        return badRequest(res, 'That domain is already connected to another site on Ivy.');
      }
      throw e;
    }
    return ok(res, {
      domain,
      status,
      live,
      detail,
      target: TARGET_CNAME,
      proof,
      proved,
    });
  } catch (err) {
    return serverError(res, err);
  }
}
