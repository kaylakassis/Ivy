// Canonical public origin for share-able URLs (booking links, public
// site URLs, invoice payment links shown to operators, etc.).
//
// Why not just use `window.location.origin`?
//   The app runs on three URLs in practice:
//     - https://joinivy.ai            (production, marketed)
//     - https://ivy-pink.vercel.app  (default Vercel deploy URL - same project)
//     - http://localhost:5173           (local dev)
//   Operators using the second one would otherwise see and copy
//   "ivy-pink.vercel.app/book/handle" from the wizard / share
//   drawer, then paste a stale URL into Instagram. We want every
//   share-able URL to read joinivy.ai regardless of which host
//   they're currently loaded on, except in dev where localhost is
//   what actually works.
const CANONICAL = 'https://joinivy.ai';

export function publicOrigin() {
  if (typeof window === 'undefined') return CANONICAL;
  const o = window.location.origin || '';
  if (o.startsWith('http://localhost') || o.startsWith('http://127.')) return o;
  return CANONICAL;
}

// Hosts the Ivy app itself runs on, as opposed to a business owner's
// own custom domain. Used to decide whether the current page is the
// platform (render the normal app) or a customer's connected domain
// (render only that owner's published site, resolved by host).
export function isPlatformHost(host) {
  const h = String(host || '').toLowerCase().replace(/:\d+$/, '');
  if (!h) return true; // SSR / unknown -> treat as platform (safe default)
  return (
    h === 'joinivy.ai' ||
    h === 'www.joinivy.ai' ||
    h === 'localhost' ||
    h.startsWith('127.') ||
    h.endsWith('.vercel.app')
  );
}

// True when `url` is an https page of Ivy itself (the marketed domain, or
// the host this page is loaded from). Used before text a user supplied is
// turned into a link for an operator (Admin > bug reports): reports saved
// before the server started checking can name any website.
export function isIvyWebPage(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  if (h === 'joinivy.ai' || h === 'www.joinivy.ai') return true;
  return typeof window !== 'undefined' && h === String(window.location.hostname || '').toLowerCase();
}

// The URL a business owner should share for their site:
//   • their VERIFIED custom domain when connected (https://theirdomain.com)
//   • otherwise their Ivy address (https://joinivy.ai/<handle>) once the
//     site is published and the name is confirmed theirs
//   • otherwise the platform URL (https://joinivy.ai/site/<handle>)
// `site` is the website-builder state object (has customDomain,
// domainStatus, handle).
// `ivyAddress` (from /api/me) is the business's short address when the
// server has confirmed the name leads to it; the short form is used only
// when it is this very site's name.
export function siteShareUrl(site, ivyAddress = null) {
  if (!site) return null;
  const verified = site.customDomain && site.domainStatus === 'verified';
  if (verified) {
    const clean = String(site.customDomain).replace(/^https?:\/\//, '').replace(/\/+$/, '');
    return `https://${clean}`;
  }
  if (site.handle && ivyAddress?.kind === 'site' && ivyAddress.name === site.handle && publicOrigin() === CANONICAL) {
    return `${CANONICAL}/${site.handle}`;
  }
  return site.handle ? `${publicOrigin()}/site/${site.handle}` : null;
}
