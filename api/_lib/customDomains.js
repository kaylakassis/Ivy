// Custom-domain policy for the website builder.
//
// A domain an owner types in is a hostname and nothing else, it is never
// one of our own hosts, and it is held by at most one Ivy site. Detaching
// a domain from the hosting project only ever happens for a domain that
// THIS workspace verified. Together these stop an owner from pointing
// their site at another business's domain, or detaching joinivy.ai itself.
//
// "Held" means VERIFIED. A domain somebody typed in and never verified is
// a claim and holds nothing: it does not stop the domain's real owner from
// connecting it. And a site only becomes verified by publishing its own
// token in the domain's DNS (domainProofRecord), which only someone who
// controls the domain can do. Pointing a domain at Ivy proves nothing:
// every Ivy site shares one address.
import { sql } from './db.js';

const HOST_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// Hosts the platform itself uses. Any subdomain of these is refused too.
function reservedRoots() {
  const extra = String(process.env.WEBSITE_RESERVED_HOSTS || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return ['joinivy.ai', 'vercel.app', 'vercel.com', 'localhost', ...extra];
}

// Lower-cased hostname, or null when the input is not a plain domain
// (scheme, path, port, IP literal, single label, odd characters).
export function normalizeCustomDomain(input) {
  if (input == null) return null;
  const s = String(input).trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/[/.]+$/, '').replace(/\.$/, '');
  if (!s) return null;
  if (!HOST_RE.test(s)) return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) return null;
  return s;
}

export function isReservedDomain(host) {
  const h = String(host || '').toLowerCase();
  if (!h) return true;
  return reservedRoots().some((root) => h === root || h.endsWith(`.${root}`));
}

// The DNS record that shows a domain belongs to one site: a TXT record
// one label below the domain (so it sits beside a CNAME without clashing)
// carrying that site's own token.
export const DOMAIN_PROOF_LABEL = '_ivy-verify';
export function domainProofRecord(domain, token) {
  const d = String(domain || '').toLowerCase().trim().replace(/\.+$/, '');
  const t = String(token || '').trim();
  if (!d || !t) return null;
  return { type: 'TXT', name: `${DOMAIN_PROOF_LABEL}.${d}`, value: `ivy-site-verification=${t}` };
}

// True when another workspace has VERIFIED this domain for its site. The
// bare and www forms count as the same domain: a visitor on either one is
// served whichever site holds either form (api/_lib/publicSite.js), and the
// shared CNAME target means DNS cannot tell two Ivy sites apart.
export async function domainHeldByOtherWorkspace(host, workspaceId) {
  const h = String(host || '').toLowerCase().trim().replace(/\.+$/, '');
  const bare = h.replace(/^www\./, '');
  const variants = Array.from(new Set([h, bare, `www.${bare}`]));
  const { rows } = await sql`
    SELECT 1 FROM websites
     WHERE lower(custom_domain) = ANY(${variants})
       AND domain_status = 'verified'
       AND workspace_id <> ${workspaceId}
     LIMIT 1`;
  return rows.length > 0;
}

// Validates a domain an owner wants to save. Returns { domain } or { error }.
export async function checkCustomDomainForWorkspace(input, workspaceId) {
  const domain = normalizeCustomDomain(input);
  if (!domain) return { error: 'Enter a domain like www.yourbusiness.com (no https://, no path).' };
  if (isReservedDomain(domain)) return { error: 'That domain cannot be connected to a site.' };
  if (await domainHeldByOtherWorkspace(domain, workspaceId)) {
    return { error: 'That domain is already connected to another site on Ivy.' };
  }
  return { domain };
}

// ── Which business a host may show ──────────────────────────────────────
// Every connected domain points at the same app, so without a check any
// domain answered for any business: theirdomain.com/site/<someone else>
// and theirdomain.com/book/<someone else> showed another business's pages
// under a name its owner never agreed to. On a connected domain only the
// business that verified it is shown. Ivy's own hosts (the reserved roots
// above, plus the configured app host) show every business as before.
function ownAppHosts() {
  const out = new Set();
  for (const v of [process.env.APP_URL, process.env.PUBLIC_HOST, process.env.VERCEL_URL]) {
    const h = String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '');
    if (h) out.add(h);
  }
  return out;
}

export function requestHost(req) {
  const raw = req?.headers?.['x-forwarded-host'] || req?.headers?.host || '';
  return String(raw).split(',')[0].trim().toLowerCase().replace(/:\d+$/, '').replace(/\.+$/, '');
}

export function isPlatformRequestHost(host) {
  const h = String(host || '').toLowerCase();
  // No host (a direct function call), an IP literal, or one of ours.
  if (!h || /^[\d.]+$/.test(h) || h.startsWith('[')) return true;
  return isReservedDomain(h) || ownAppHosts().has(h);
}

// True when the page of `workspaceId` may be served on this request's
// host: always on Ivy's own hosts; on any other host only for the business
// that verified that domain (bare and www count as one, as in
// api/_lib/publicSite.js).
export async function hostShowsWorkspace(req, workspaceId) {
  const host = requestHost(req);
  if (isPlatformRequestHost(host)) return true;
  if (!workspaceId) return false;
  const bare = host.replace(/^www\./, '');
  const variants = Array.from(new Set([host, bare, `www.${bare}`]));
  const { rows } = await sql`
    SELECT 1 FROM websites
     WHERE lower(custom_domain) = ANY(${variants})
       AND domain_status = 'verified'
       AND workspace_id = ${workspaceId}
     LIMIT 1`;
  return rows.length > 0;
}

// For every public route that names a business (in its address or in what
// was sent): answers "not found" and returns true when the request came in
// on a connected domain that belongs to some other business. One rule for
// pages and for the things a page does (send a message, start a checkout,
// join a waitlist), so a domain can never front for a business that did
// not connect it. Use: if (await refusedOnThisHost(req, res, id)) return;
export async function refusedOnThisHost(req, res, workspaceId) {
  if (await hostShowsWorkspace(req, workspaceId)) return false;
  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify({ error: 'Not found' }));
  return true;
}

// Pages that belong to Ivy itself and to no single business (a Shop that
// groups several businesses, Ivy's short addresses) are shown on Ivy's own
// hosts only: on a connected domain they would appear under a name their
// owners never agreed to.
export function onConnectedDomain(req) {
  return !isPlatformRequestHost(requestHost(req));
}
