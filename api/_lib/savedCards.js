// Saved card for repeat invoices.
//
// A client who pays a business's invoice by card can tick "Save this card
// for future invoices from <business>". The card lives in Stripe on the
// BUSINESS'S connected account (a Customer there, keyed to the client's
// email within that workspace); Ivy keeps only the Stripe customer id, the
// payment method id and the brand / last4 / expiry on the clients row - the
// same columns the portal's "save a card on file" flow already uses, so a
// card saved either way shows up on both surfaces. Raw card data never
// touches Ivy.
//
// Clients rows are workspace-scoped, so a card saved with business A is
// invisible to business B by construction: every read and write here is
// pinned to (clients.id, clients.workspace_id).
import { sql } from './db.js';
import {
  findOrCreateCustomer, fetchPaymentIntent, fetchPaymentMethod,
  setDefaultPaymentMethod, chargeOffSession, hideCardFromCheckout, listCustomerCards,
} from './stripe.js';
import { LIMIT_CODE } from './newBusinessLimits.js';

// Display fragments only - never Stripe ids.
export function describeSavedCard(row) {
  if (!row?.payment_method_id) return null;
  return {
    brand:    row.payment_method_brand || null,
    last4:    row.payment_method_last4 || null,
    expMonth: row.payment_method_exp_month || null,
    expYear:  row.payment_method_exp_year || null,
  };
}

// The saved card the public invoice page may offer for THIS invoice: the
// invoice's own client row in the invoice's own workspace. Returns the raw
// row (ids included) for server use; callers expose describeSavedCard().
export async function savedCardRowForInvoice(inv) {
  if (!inv?.client_id || !inv?.workspace_id) return null;
  const { rows } = await sql`
    SELECT id, workspace_id, email, name, stripe_customer_id,
           payment_method_id, payment_method_brand, payment_method_last4,
           payment_method_exp_month, payment_method_exp_year
      FROM clients
     WHERE id = ${inv.client_id} AND workspace_id = ${inv.workspace_id}
     LIMIT 1
  `;
  return rows[0] || null;
}

// Find or mint the Stripe Customer (on the connected account) for a client
// and remember its id. Workspace-pinned UPDATE so a bad client id can never
// link a customer onto another tenant's row.
export async function ensureStripeCustomer({ creds, client }) {
  if (client.stripe_customer_id) return client.stripe_customer_id;
  if (!client.email) return null;
  const cust = await findOrCreateCustomer({
    secretKey: creds.secretKey, stripeAccount: creds.stripeAccount,
    email: client.email, name: client.name,
    workspaceId: client.workspace_id, clientId: client.id,
  });
  await sql`
    UPDATE clients SET stripe_customer_id = ${cust.id}, updated_at = NOW()
     WHERE id = ${client.id} AND workspace_id = ${client.workspace_id}
  `;
  return cust.id;
}

// After a Checkout payment that asked for setup_future_usage, read the
// PaymentIntent's payment method and keep brand/last4/expiry + ids on the
// client row. Idempotent (plain overwrite with the same values). Returns
// the stored display fragment or null when nothing could be saved.
export async function storeCardFromPaymentIntent({ creds, workspaceId, clientId, paymentIntentId, customerId = null }) {
  if (!creds || !workspaceId || !clientId || !paymentIntentId) return null;
  const pi = await fetchPaymentIntent({
    secretKey: creds.secretKey, stripeAccount: creds.stripeAccount, paymentIntentId,
  });
  const pmId = typeof pi.payment_method === 'string' ? pi.payment_method : pi.payment_method?.id;
  if (!pmId) return null;
  // Only reusable methods are worth keeping; a one-off card (no
  // setup_future_usage) or a bank debit is not a saved card.
  if (pi.setup_future_usage !== 'off_session' && pi.setup_future_usage !== 'on_session') return null;
  const pm = typeof pi.payment_method === 'object' && pi.payment_method?.card
    ? pi.payment_method
    : await fetchPaymentMethod({ secretKey: creds.secretKey, stripeAccount: creds.stripeAccount, paymentMethodId: pmId });
  if (pm?.type && pm.type !== 'card') return null;
  const card = pm?.card || {};
  const cust = customerId || (typeof pi.customer === 'string' ? pi.customer : pi.customer?.id) || null;
  const upd = await sql`
    UPDATE clients SET
      stripe_customer_id       = COALESCE(${cust}, stripe_customer_id),
      payment_method_id        = ${pmId},
      payment_method_brand     = ${card.brand || null},
      payment_method_last4     = ${card.last4 || null},
      payment_method_exp_month = ${card.exp_month || null},
      payment_method_exp_year  = ${card.exp_year || null},
      updated_at               = NOW()
    WHERE id = ${clientId} AND workspace_id = ${workspaceId}
    RETURNING payment_method_id, payment_method_brand, payment_method_last4,
              payment_method_exp_month, payment_method_exp_year
  `;
  if (upd.rows.length === 0) return null;
  if (cust) {
    try {
      await setDefaultPaymentMethod({
        secretKey: creds.secretKey, stripeAccount: creds.stripeAccount,
        customerId: cust, paymentMethodId: pmId,
      });
    } catch { /* non-fatal */ }
  }
  return describeSavedCard(upd.rows[0]);
}

// Charge an invoice off-session with the client's saved card on the
// connected account. Returns one of:
//   { outcome: 'succeeded', paymentIntent }   - money moved; caller fulfils
//   { outcome: 'requires_action', paymentIntent? } - bank wants 3DS; caller
//                                               falls back to Checkout
//   { outcome: 'declined', message }          - card refused; caller offers
//                                               another way to pay
// Never throws for Stripe-side outcomes; only for programmer errors.
//
// The idempotency key. The payment provider keeps the first answer to a
// key for 24 hours and replays it for every repeat. The key used to be
// the invoice and the amount only, which made two things go wrong after a
// refusal: trying the same card again that day (say, after topping up the
// account) replayed the old refusal without asking the bank, and trying a
// REPLACED card was rejected outright because the request no longer
// matched the one the key was first used with.
//
// The key is now invoice + amount + card + how many times this invoice's
// saved card has been refused. A double tap or a retry after a timeout
// still carries the same key (the counter only moves on a definite
// refusal), so it still cannot charge twice.
export function savedCardChargeKey({ invoiceId, amountCents, paymentMethodId, attempt }) {
  return `inv-saved-${invoiceId}-${amountCents}-${paymentMethodId}-a${Number(attempt) || 0}`;
}

// Did the provider give a definite "no", or do we not know what happened?
// No answer, provider trouble, rate limiting, or the same key still in
// flight all mean money may or may not have moved: the next try must
// carry the SAME key so it finds out instead of charging again.
function chargeResultUnknown(err) {
  if (err?.code === LIMIT_CODE) return false;
  return !err?.status || err.status >= 500 || err.status === 429 || err.stripeCode === 'idempotency_key_in_use';
}

export async function chargeInvoiceWithSavedCard({ creds, inv, client, amountCents, currency }) {
  if (!client?.stripe_customer_id || !client?.payment_method_id) {
    return { outcome: 'declined', message: 'No saved card on file for this business.' };
  }
  // Read fresh, not from the caller's copy of the invoice: a refusal a
  // moment ago in another tab must count.
  const counted = await sql`SELECT saved_card_attempts FROM invoices WHERE id = ${inv.id} AND workspace_id = ${inv.workspace_id}`;
  const attempt = Number(counted.rows[0]?.saved_card_attempts) || 0;
  // A definite refusal uses this key up. Conditional on the count we read,
  // so two taps that both got the same refusal move it once.
  const keyUsedUp = () => sql`
    UPDATE invoices SET saved_card_attempts = saved_card_attempts + 1
     WHERE id = ${inv.id} AND workspace_id = ${inv.workspace_id} AND saved_card_attempts = ${attempt}`
    .catch((e) => console.error('[saved-card] could not count the refusal:', e.message));
  try {
    const pi = await chargeOffSession({
      secretKey: creds.secretKey, stripeAccount: creds.stripeAccount,
      customerId: client.stripe_customer_id,
      paymentMethodId: client.payment_method_id,
      amountCents, currency,
      description: `Invoice ${inv.number}`,
      metadata: {
        invoice_id: inv.id, invoice_number: inv.number, workspace_id: inv.workspace_id,
        client_id: client.id, source: 'saved_card',
      },
      // A double tap or a function retry returns Stripe's original
      // PaymentIntent instead of charging twice (see savedCardChargeKey).
      idempotencyKey: savedCardChargeKey({ invoiceId: inv.id, amountCents, paymentMethodId: client.payment_method_id, attempt }),
    });
    if (pi.status === 'succeeded') return { outcome: 'succeeded', paymentIntent: pi };
    if (pi.status === 'requires_action' || pi.status === 'requires_confirmation' || pi.status === 'requires_payment_method') {
      return { outcome: 'requires_action', paymentIntent: pi };
    }
    if (pi.status === 'processing') return { outcome: 'succeeded', paymentIntent: pi, processing: true };
    await keyUsedUp();
    return { outcome: 'declined', message: 'The saved card could not be charged.' };
  } catch (err) {
    // The new-business limit refuses before anything is sent: no key was
    // used, nothing to count.
    if (err?.code === LIMIT_CODE) return { outcome: 'declined', message: err.message };
    // We do not know whether money moved. Keep the key as it is, so the
    // next tap asks about THIS charge instead of making a second one.
    if (chargeResultUnknown(err)) {
      return { outcome: 'declined', unknown: true, message: 'We could not confirm that payment. Please try again in a moment.' };
    }
    // Stripe answers 402 with code authentication_required when the bank
    // insists on 3DS for an off-session charge; everything else is a
    // decline the client has to resolve with a different card.
    if (err.stripeCode === 'authentication_required' || /authentication/i.test(err.message || '')) {
      return { outcome: 'requires_action' };
    }
    await keyUsedUp();
    return { outcome: 'declined', message: err.message || 'The saved card was declined.' };
  }
}

// One business's saved cards, swept: any card Stripe would offer again on a
// payment page (allow_redisplay "always") is turned to "limited". New cards
// are limited as they are saved (hideCardFromCheckout); this is for the ones
// saved before that, and for older cards left on a customer after a
// replacement. Every Stripe customer on a client row of THIS workspace is
// looked at, all of its cards, not only the one on the row.
//
// apply=false (the default) changes nothing and only counts. Returns
// { customers, notFound, cards, alreadyHidden, toHide, hidden, failed, errors, unreachable }.
// unreachable: Stripe refused the account itself (401: the key is not
// valid; 403: this key may not act on this account, for example after the
// business disconnected it on Stripe's side). Every further customer of
// that business would be refused the same way, so the sweep stops there
// and reports it once: { status, message, customersLeft }. It is null when
// the account answered.
// notFound: customers Stripe says it does not have. One or two were deleted
// there. ALL of them means the wrong key or the wrong mode (a test key
// answers "not found" for every live customer), so the caller must not read
// that as "nothing to change".
//
// In pieces (the Admin button, api/_lib/opsJobs.js, which has to answer
// before a request times out): `deadline` is a clock time in milliseconds.
// Once it has passed the sweep stops after the customer it is on and says
// where in `stoppedAfter`; pass that back as `afterCustomerId` to carry on.
// At least one customer is always done, so a run always moves forward.
export async function hideSavedCardsForWorkspace({ workspaceId, creds, apply = false, onCard = null, afterCustomerId = null, deadline = null }) {
  const out = { customers: 0, notFound: 0, cards: 0, alreadyHidden: 0, toHide: 0, hidden: 0, failed: 0, errors: [], unreachable: null, stoppedAfter: null };
  if (!workspaceId || !creds) return out;
  const after = afterCustomerId ? String(afterCustomerId) : null;
  const { rows } = await sql`
    SELECT DISTINCT stripe_customer_id FROM clients
     WHERE workspace_id = ${workspaceId} AND stripe_customer_id IS NOT NULL
       AND (${after}::text IS NULL OR stripe_customer_id > ${after}::text)
     ORDER BY stripe_customer_id
  `;
  const timeUp = (i) => deadline && Date.now() >= deadline && i < rows.length - 1;
  for (let i = 0; i < rows.length; i += 1) {
    const customerId = rows[i].stripe_customer_id;
    let cards;
    try {
      cards = await listCustomerCards({ secretKey: creds.secretKey, stripeAccount: creds.stripeAccount, customerId });
    } catch (err) {
      // The account itself was refused. Asking again for each of its other
      // customers would only repeat the refusal (thousands of calls and
      // error lines for a large business), so stop and say it once.
      if (err.status === 401 || err.status === 403) {
        out.unreachable = { status: err.status, message: err.message, customersLeft: rows.length - i };
        return out;
      }
      out.customers += 1;
      // A customer deleted in Stripe has no cards to show anyone; counted,
      // so a run where none can be found is not mistaken for a clean one.
      if (err.status === 404) out.notFound += 1;
      else { out.failed += 1; out.errors.push(`${customerId}: ${err.message}`); }
      if (timeUp(i)) { out.stoppedAfter = customerId; return out; }
      continue;
    }
    out.customers += 1;
    for (const pm of cards) {
      out.cards += 1;
      if (pm.allow_redisplay !== 'always') { out.alreadyHidden += 1; continue; }
      out.toHide += 1;
      if (onCard) onCard({ customerId, paymentMethodId: pm.id, brand: pm.card?.brand || null, last4: pm.card?.last4 || null });
      if (!apply) continue;
      const done = await hideCardFromCheckout({ secretKey: creds.secretKey, stripeAccount: creds.stripeAccount, paymentMethodId: pm.id });
      if (done) out.hidden += 1; else { out.failed += 1; out.errors.push(`${pm.id}: could not be updated`); }
    }
    if (timeUp(i)) { out.stoppedAfter = customerId; return out; }
  }
  return out;
}
