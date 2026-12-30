// Security helpers for API handlers.
//
// Used as a guard at the top of every state-changing endpoint. Blocks requests
// that don't originate from this same site, so even if a user lands on a
// hostile page while logged in, that page can't trigger destructive POST/PATCH/
// DELETE calls against our API on their behalf (CSRF defense-in-depth on top
// of the SameSite=lax session cookie).
import { stampRequestId } from './monitoring.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function siteHost(req) {
  // Vercel sets x-forwarded-host with the request hostname. Fall back to host.
  return (req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase();
}

function originHost(headerValue) {
  if (!headerValue) return '';
  try {
    return new URL(headerValue).host.toLowerCase();
  } catch {
    return '';
  }
}

// Returns true if the request's origin/referer matches the request's own host.
// Returns 403 (and false) if the origin/referer is set and doesn't match.
// If neither is present (e.g. server-to-server, curl, native fetch from same
// origin without origin header), we allow it - the SameSite cookie is still in
// place to block hostile contexts.
export function requireSameOrigin(req, res) {
  // Every authenticated handler routes through here, so it's the right
  // place to stamp the request ID + echo it on the response. Idempotent
  // - repeated calls return the existing ID.
  stampRequestId(req, res);

  if (SAFE_METHODS.has(req.method)) return true;
  if (sameOriginRequest(req)) return true;

  res.status(403).json({ error: 'Forbidden: cross-site request blocked' });
  return false;
}

// The check itself, for any method, answering nothing: true when the
// request's Origin/Referer say it came from this site (or from the app).
// requireSameOrigin above is this plus the 403; api/_lib/cronAuth.js uses
// it directly, because it has no response to write to.
export function sameOriginRequest(req) {
  const host = siteHost(req);
  if (!host) return true;

  const origin  = originHost(req.headers.origin);
  const referer = originHost(req.headers.referer);

  // An Origin header that is there but names no site ("null", or anything
  // else that is not a web address) is not the same as no Origin header.
  // Browsers send "null" from places that have no origin of their own: a
  // sandboxed frame, a data: page, a form posted from one. A hostile page
  // can put its form in such a frame and tell the browser to send no
  // Referer, and the request used to arrive looking like it had neither
  // header and was let through, which is how a visitor could be signed in
  // to somebody else's account without knowing. It passes only when the
  // Referer shows the request came from one of our own pages (our page
  // shown inside a sandboxed frame on a customer's site).
  const rawOrigin = String(req.headers.origin || '').trim();
  if (rawOrigin && !origin) {
    return !!referer && referer === host;
  }

  // If neither header is present, fall back to the SameSite cookie defense.
  if (!origin && !referer) return true;

  // Allow only if at least one of origin/referer matches the request host.
  if (origin === host || referer === host) return true;

  // Native iOS/Android Capacitor shell. The WebView origin is
  // `capacitor://localhost` (iOS) / `https://localhost` or `http://localhost`
  // (Android) - originHost() reduces all of them to `localhost`. Those can
  // never match our API host, but the request is
  // legitimate. We gate on the X-Client-Platform marker AND on Capacitor's
  // fixed localhost origin together: a malicious page on a real
  // localhost-bound dev server can't spoof the platform header from
  // browser JS (custom headers trigger CORS preflight, which our
  // vercel.json only ack's for the Capacitor origins).
  const platform = req.headers['x-client-platform'] || req.headers['X-Client-Platform'];
  if ((platform === 'ios' || platform === 'android') && (origin === 'localhost' || referer === 'localhost')) {
    return true;
  }

  return false;
}

// Sanitises an error message for the client. In production we don't return raw
// exception text (could leak SQL fragments, file paths, internal IDs). In dev
// we keep the original message so debugging stays easy.
export function safeErrorMessage(err) {
  if (process.env.NODE_ENV === 'production') {
    // Allow our own short, intentional messages through - anything that looks
    // like a stack trace or DB error gets replaced.
    const msg = err?.message || '';
    if (msg && msg.length < 200 && !/(at |stack|postgres|neon|pg_|sql|relation)/i.test(msg)) {
      return msg;
    }
    return 'Server error';
  }
  return err?.message || 'Server error';
}
