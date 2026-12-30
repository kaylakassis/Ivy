// What "Stripe really has", for tests that post events to the webhook a
// business runs on its own Stripe keys (api/webhooks/stripe/[workspaceId].js).
//
// That webhook no longer acts on an event alone: the business chose its own
// signing secret, so it reads the checkout session (or payment) back from
// Stripe and fulfils from Stripe's copy (api/_lib/stripeEventCheck.js). A
// test that posts an event there first says what Stripe holds:
//
//   import { stripeHas, stripeHeld } from './_lib/stripeHas.mjs';
//   stripeHas(session);                       // before posting the event
//   const held = stripeHeld(url, method);     // in the stand-in for Stripe
//   if (held) return json(held);
//
// Only an exact GET of a checkout session or payment that was registered is
// answered; everything else falls through to the test's own stand-in.
const held = new Map();

export function stripeHas(object) {
  if (object?.id) held.set(String(object.id), object);
  return object;
}

export function stripeHeld(url, method = 'GET') {
  if (String(method || 'GET').toUpperCase() !== 'GET') return null;
  let path;
  try { path = new URL(String(url)).pathname; } catch { return null; }
  const m = path.match(/^\/v1\/(?:checkout\/sessions|payment_intents)\/([^/]+)$/);
  return m ? held.get(decodeURIComponent(m[1])) || null : null;
}
