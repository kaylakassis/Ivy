// Persisted record of webhook deliveries we could not handle, so the
// operator finds out by email (api/cron/ops-alerts.js) instead of from a
// provider's retry dashboard. Two kinds of row:
//   event_type 'signature_verification'  the provider's signature or
//                                         bearer check failed
//   event_type <provider event type>      the handler threw after verifying
//   event_type 'card_not_hidden'          a card was saved, but Stripe could
//                                         not be told to keep it off its
//                                         payment pages (hideCardFromCheckout)
//
// Best-effort by design: this must never change what the webhook returns
// to the provider, so every failure here is swallowed.
//
// A delivery that has NOT been verified yet (the signature or bearer check
// is what failed) is recorded only when it carries the provider's own
// credential, in the provider's own form: pass `req` for those. The webhook
// addresses are public, so a request with no signature at all is a stranger
// or a scanner, not a provider whose secret was rotated; a handful of those
// used to raise the operator's critical alert. They get the same answer as
// before and leave no row. What is still recorded, and still alerts: a
// delivery that is signed the way the provider signs and does not check
// out. That is what a rotated or misrouted secret looks like, and it cannot
// be told from a careful imitation without the secret itself.
import { sql } from './db.js';

export const SIGNATURE_FAILURE = 'signature_verification';
export const CARD_NOT_HIDDEN = 'card_not_hidden';

const header = (req, name) => {
  const v = req?.headers?.[name] ?? req?.headers?.[name.toLowerCase()];
  return typeof v === 'string' ? v.trim() : '';
};
// "t=<seconds>,v1=<64 hex>" in any order, as Stripe sends it.
const stripeSigned = (req) => {
  const parts = header(req, 'stripe-signature').split(',').map((p) => p.trim());
  return parts.some((p) => /^t=\d{9,11}$/.test(p)) && parts.some((p) => /^v1=[0-9a-f]{64}$/i.test(p));
};
const SIGNED_BY = {
  stripe: stripeSigned,
  'stripe-platform': stripeSigned,
  billing: stripeSigned,
  // Base64 of an HMAC-SHA256 (Square) and of an HMAC-SHA1 (Twilio).
  square: (req) => /^[A-Za-z0-9+/]{43}=$/.test(header(req, 'x-square-hmacsha256-signature')),
  twilio: (req) => /^[A-Za-z0-9+/]{27}=$/.test(header(req, 'x-twilio-signature')),
  paypal: (req) => ['paypal-transmission-id', 'paypal-transmission-sig', 'paypal-transmission-time', 'paypal-cert-url', 'paypal-auth-algo']
    .every((h) => header(req, h) !== ''),
  revenuecat: (req) => header(req, 'authorization') !== '',
};

// true when an unverified request at least presents what `source` signs
// its deliveries with. An unknown source is judged signed (recorded).
export function carriesProviderSignature(source, req) {
  const check = SIGNED_BY[String(source || '')];
  return check ? check(req) : true;
}

export async function recordWebhookFailure(info) {
  try {
    const { source, eventType, message, req } = info || {};
    if (req && !carriesProviderSignature(source, req)) return;
    await sql`
      INSERT INTO webhook_failures (source, event_type, message)
      VALUES (${String(source || 'unknown').slice(0, 80)},
              ${eventType ? String(eventType).slice(0, 120) : null},
              ${redact(message)})
    `;
  } catch { /* never let bookkeeping fail a webhook */ }
}

function redact(m) {
  return String(m?.message || m || '')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/\b(sk|rk|whsec)_[A-Za-z0-9_]+/g, '[key]')
    .slice(0, 500);
}
