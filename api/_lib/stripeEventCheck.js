// "Is this payment real?" for the webhook a business runs on its OWN
// Stripe keys (api/webhooks/stripe/[workspaceId].js).
//
// On that path the business typed in both the secret key and the webhook
// signing secret. A valid signature therefore proves only that the sender
// knows a value the business itself chose: the business can sign any event
// it likes and post it to its own webhook address. One made-up "checkout
// paid" event for a gift card emailed a gift card, in Ivy's name and with
// the business's own wording, to whatever address the event named, as many
// times as it was sent.
//
// So an event on that path is only a hint to go and look. Before anything
// is fulfilled, the checkout session or payment it names is read back from
// Stripe with the stored key, and what Stripe returns (not what the event
// said) is what gets fulfilled: the amount, the currency, the paid status
// and the metadata are all Stripe's own.
//
// The business also controls that Stripe account, and in TEST mode a
// "paid" checkout costs nothing. A live deployment does not act on test
// mode payments at all (stripeTestModeAllowed).
//
// The platform webhook (api/webhooks/stripe-platform.js) does not need
// this: its signing secret is Ivy's and no business ever sees it.
import { fetchCheckoutSession, fetchPaymentIntent, platformStripeSecret } from './stripe.js';

// A production deployment running on live platform keys takes real money
// only. Anywhere else (local, preview, or a production deployment that is
// itself still on test keys before launch) test mode is the normal case.
export function stripeTestModeAllowed() {
  if (process.env.VERCEL_ENV !== 'production') return true;
  return /^(sk|rk)_test_/.test(platformStripeSecret() || '');
}

// Does this secret key belong to Stripe's test mode?
export function isStripeTestKey(secretKey) {
  return /^(sk|rk)_test_/.test(String(secretKey || ''));
}

const missing = (err) => err?.status === 404 || err?.stripeCode === 'resource_missing';

// Read the event's object back from Stripe. Returns
//   { object }            Stripe's own copy: fulfil from this
//   { refused: reason }   not a real payment for this business: do nothing
// Throws when Stripe could not be asked (down, rate limited, key refused),
// so the caller answers 5xx and the event is sent again later.
export async function stripeCopyOfEventObject({ creds, event, kind }) {
  const claimed = event?.data?.object || {};
  if (!creds?.secretKey) return { refused: 'no stored Stripe key to confirm the event with' };
  if (!claimed.id || typeof claimed.id !== 'string') return { refused: 'event names no object' };
  if (!stripeTestModeAllowed() && event.livemode !== true) return { refused: 'test mode event on a live deployment' };
  let object;
  try {
    object = kind === 'payment_intent'
      ? await fetchPaymentIntent({ secretKey: creds.secretKey, stripeAccount: creds.stripeAccount, paymentIntentId: claimed.id })
      : await fetchCheckoutSession({ secretKey: creds.secretKey, stripeAccount: creds.stripeAccount, sessionId: claimed.id });
  } catch (err) {
    if (missing(err)) return { refused: 'Stripe has no such object for this business' };
    throw err;
  }
  if (!object || object.id !== claimed.id) return { refused: 'Stripe returned a different object' };
  if (!stripeTestModeAllowed() && object.livemode !== true) return { refused: 'test mode payment on a live deployment' };
  if (kind === 'payment_intent') {
    if (object.status !== 'succeeded') return { refused: `payment is ${object.status || 'unknown'}, not succeeded` };
    return { object };
  }
  // A paid checkout always has a payment behind it. Everything that is
  // issued once per purchase (a gift card above all) is keyed on that
  // payment, so a "paid" session without one could be replayed for ever.
  if (object.mode === 'payment' && object.payment_status === 'paid' && !object.payment_intent) {
    return { refused: 'paid session has no payment' };
  }
  return { object };
}
