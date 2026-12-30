// POST /api/webhooks/stripe-platform  (public, signature-verified)
//
// Platform-level Stripe webhook for Account-Links / Express-onboarded
// workspaces. Owners on the modern Connect flow don't paste a
// per-workspace webhook secret - events for every connected account
// arrive here using the single platform-level STRIPE_WEBHOOK_SECRET.
//
// Dispatch:
//   • Look up workspace_id from finance_settings WHERE
//     stripe_connect_user_id = event.account.
//   • Handle account.updated (status refresh).
//   • Handle checkout.session.completed for payments + save-card, and the
//     checkout.session.async_payment_{succeeded,failed} pair that delayed
//     methods (ACH Direct Debit) settle through.
//   • Other event types succeed quietly so Stripe stops retrying.
//
// The legacy per-workspace webhook at /api/webhooks/stripe/[workspaceId]
// stays for backward compatibility - workspaces that pasted keys
// manually still ride that path.
import { sql } from '../_lib/db.js';
import { resolveMergedClientId } from '../_lib/clientResolve.js';
import { checkoutCompleted } from '../_lib/checkoutClients.js';
import { readRawBody } from '../_lib/body.js';
import {
  verifyWebhookSignature, platformWebhookSecret, platformStripeSecret,
  fetchAccountSummary, fetchPaymentMethod, setDefaultPaymentMethod, hideCardFromCheckout,
} from '../_lib/stripe.js';
import { applySubscriptionState } from '../_lib/memberships.js';
import { recordStripeMembershipPayment, recordLatestMembershipInvoice } from '../_lib/membershipRevenue.js';
import { applyProgramSubscription, revokeProgramPurchaseForRefund } from '../_lib/programs.js';
import { releaseProgramHolds } from '../_lib/programHolds.js';
import {
  fulfillCheckoutSession, fulfillInvoicePaymentIntent, failInvoiceAsyncPayment,
  syncRefundToPurchases,
} from '../_lib/checkoutFulfillment.js';
import { applyStripeChargeRefundToInvoice } from '../_lib/invoiceRefundSync.js';
import { markProcessed, releaseProcessed, withEventClaims } from '../_lib/webhookDedup.js';
import { fetchWithTimeout } from '../_lib/fetchTimeout.js';
import { methodNotAllowed, ok, serverError } from '../_lib/json.js';
import { applyStripeAccountStatus, recordRiskEvent } from '../_lib/riskHold.js';
import { recordWebhookFailure, SIGNATURE_FAILURE, CARD_NOT_HIDDEN } from '../_lib/webhookFailures.js';

export const config = { api: { bodyParser: false } };

// Platform secret + Stripe-Account header for follow-up API calls on the
// connected account (saved-card lookups). Null when the platform key is
// not configured so fulfilment simply skips those extras.
function platformCreds(acctId) {
  const secretKey = platformStripeSecret();
  return secretKey ? { secretKey, stripeAccount: acctId } : null;
}

// Wrapped so the event claim is stamped complete only once this returns
// (api/_lib/webhookDedup.js).
export default withEventClaims(handler);
async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  // Tracked across the try so the catch can release the dedup claim and
  // let Stripe's retry re-process the event instead of getting silently
  // deduped on a transient error. Same pattern as stripe/[workspaceId].js.
  let claimedEventId = null;
  let eventType = null;
  try {
    const secret = platformWebhookSecret();
    if (!secret) {
      return res.status(500).json({ error: 'Platform webhook secret not configured' });
    }

    const rawBody = await readRawBody(req);
    let event;
    try {
      event = verifyWebhookSignature({
        payload: rawBody,
        header: req.headers['stripe-signature'],
        secret,
      });
    } catch (err) {
      await recordWebhookFailure({ source: 'stripe-platform', eventType: SIGNATURE_FAILURE, message: err.message, req });
      return res.status(400).json({ error: `Webhook verification failed: ${err.message}` });
    }
    eventType = event.type;

    // Dedup BEFORE any processing. Use a distinct 'stripe-platform'
    // provider tag so platform-level events don't collide with
    // per-workspace Connect events of the same id (they shouldn't,
    // but defense-in-depth is cheap here).
    if (!await markProcessed('stripe-platform', event.id, null)) {
      return ok(res, { received: true, deduped: true });
    }
    claimedEventId = event.id;

    // event.account = the connected account id. Platform events
    // (originating from the platform itself, not a connected acct)
    // have no event.account - we no-op those.
    const acctId = event.account;
    if (!acctId) {
      return ok(res, { received: true, ignored: 'platform-level event (no connected account)' });
    }

    const { rows } = await sql`
      SELECT workspace_id FROM finance_settings
       WHERE stripe_connect_user_id = ${acctId}
       LIMIT 1
    `;
    const workspaceId = rows[0]?.workspace_id;
    if (!workspaceId) {
      // Unknown connected acct - could be a stale acct from a workspace
      // that disconnected. Acknowledge so Stripe stops retrying.
      return ok(res, { received: true, ignored: 'unknown connected account' });
    }

    // account.updated - Stripe sends this when charges_enabled / details_submitted
    // / payouts_enabled flips. Resync the local row so the owner's
    // /finance page reflects current status without a manual refresh.
    if (event.type === 'account.updated') {
      try {
        const platformKey = platformStripeSecret();
        if (platformKey) {
          const summary = await fetchAccountSummary({
            secretKey: platformKey, stripeAccount: acctId,
          });
          const status = summary.chargesEnabled ? 'complete' : 'pending';
          await sql`
            UPDATE finance_settings SET
              stripe_account_label     = ${summary.label},
              stripe_connect_livemode  = ${!!summary.livemode},
              stripe_onboarding_status = ${status}
            WHERE workspace_id = ${workspaceId}
          `;
          // Fraud protection: a rejected account takes the business
          // offline and tells the operator; a review or restriction is
          // flagged in Admin > Risk (api/_lib/riskHold.js).
          await applyStripeAccountStatus({
            workspaceId, accountId: acctId, disabledReason: summary.disabledReason, summary,
          });
        }
      } catch (err) {
        console.warn('[stripe-platform] account.updated refresh failed:', err.message);
      }
      return ok(res, { received: true, applied: 'account-status' });
    }

    // A card payment that failed or that Stripe blocked, on a connected
    // account. Several in a short time is the pattern of someone testing
    // stolen cards through a fake business; Admin > Risk counts these.
    // (Arrives only if these event types are ticked on the Connect
    // webhook in Stripe; harmless when they are not.)
    if (event.type === 'charge.failed' || event.type === 'payment_intent.payment_failed') {
      const o = event.data?.object || {};
      const outcome = o.outcome || o.last_payment_error || {};
      const blocked = outcome.type === 'blocked';
      // One failed attempt sends both event types; count it once, by charge.
      const chargeId = String((event.type === 'charge.failed' ? o.id : (o.latest_charge?.id || o.latest_charge)) || o.id || '').slice(0, 40) || null;
      const seen = chargeId
        ? await sql`SELECT 1 FROM risk_events WHERE workspace_id = ${workspaceId} AND kind IN ('payment_failed', 'payment_blocked') AND detail->>'stripe_id' = ${chargeId} LIMIT 1`
        : { rows: [] };
      if (seen.rows.length === 0) {
        await recordRiskEvent(workspaceId, blocked ? 'payment_blocked' : 'payment_failed', {
          amount_cents: Number(o.amount) || null,
          currency: o.currency || null,
          reason: String(outcome.reason || outcome.code || o.failure_code || '').slice(0, 60) || null,
          stripe_id: chargeId,
        });
      }
      return ok(res, { received: true, applied: 'risk-event' });
    }

    // Membership subscription lifecycle. customer.subscription.* events
    // move client_memberships state - created flips to 'active' when
    // checkout completes; updated handles renewals/past_due; deleted
    // marks cancelled. We require metadata.purpose='membership' so an
    // owner's other Stripe subscriptions (if any) don't get mis-routed
    // into Ivy's membership table.
    if (event.type === 'customer.subscription.created'
     || event.type === 'customer.subscription.updated'
     || event.type === 'customer.subscription.deleted') {
      const sub = event.data?.object || {};
      const eventWorkspaceId = sub.metadata?.workspace_id;
      if (eventWorkspaceId && eventWorkspaceId !== workspaceId) {
        return res.status(400).json({ error: 'workspace mismatch' });
      }
      // No metadata.purpose gate: applySubscriptionState handles both
      // Ivy-originated subs (metadata.purpose='membership') AND
      // Stripe-Dashboard-originated subs (matched via customer +
      // price lookups). Returns 'race' / 'mismatch' for anything that
      // doesn't resolve to a known client + tier in this workspace.
      // stripeContext lets it fetch unknown customers and auto-provision
      // a clients row when the Dashboard-originated path can't match.
      // Programs sold on a subscription carry metadata.purpose='program';
      // their access lives in program_enrollments, not memberships.
      if (sub.metadata?.purpose === 'program') {
        const result = await applyProgramSubscription({ workspaceId, sub });
        return ok(res, { received: true, applied: 'program-subscription', result });
      }
      const platformKey = platformStripeSecret();
      const result = await applySubscriptionState({
        workspaceId, sub,
        stripeContext: platformKey ? { secretKey: platformKey, stripeAccount: acctId } : undefined,
      });
      // The payment behind this change counts as revenue
      // (api/_lib/membershipRevenue.js). Looked at here as well as on
      // invoice.paid because the payment event can arrive before the
      // membership row exists. Never fails the state change: the daily
      // reconcile records anything this misses.
      let payment = null;
      if (result === 'ok' || result === 'created' || result === 'retiered') {
        try { payment = await recordLatestMembershipInvoice({ workspaceId, sub, creds: platformCreds(acctId) }); }
        catch (e) { console.warn('[stripe-platform] membership payment not recorded yet:', e.message); }
      }
      return ok(res, { received: true, applied: 'membership-state', result, payment });
    }

    // A subscription invoice was paid: a membership's first payment or a
    // renewal. Recorded as a paid invoice so it counts in every revenue
    // figure. Stripe sends both events for one payment; the second finds
    // it already recorded. Invoices for anything that is not a membership
    // of this business (a program subscription, one made outside the app)
    // are acknowledged and left alone.
    if (event.type === 'invoice.paid' || event.type === 'invoice.payment_succeeded') {
      const result = await recordStripeMembershipPayment({
        workspaceId, invoice: event.data?.object || {}, creds: platformCreds(acctId),
      });
      return ok(res, { received: true, applied: 'membership-payment', result });
    }

    // checkout.session.completed - payment OR save-card flows. We
    // ignore subscription mode here because the customer.subscription.*
    // events above carry the full subscription state we need.
    if (event.type === 'checkout.session.completed') {
      const session = event.data?.object || {};
      const eventWorkspaceId = session.metadata?.workspace_id;

      // Defense-in-depth: if metadata supplied a workspace, it must match.
      if (eventWorkspaceId && eventWorkspaceId !== workspaceId) {
        return res.status(400).json({ error: 'workspace mismatch' });
      }
      // The buyer finished a checkout: their client record is no longer
      // an unpaid one the nightly sweep may remove (checkoutClients.js).
      await checkoutCompleted({ workspaceId, session });

      // Save-card flow (client portal "save card on file").
      if (session.mode === 'setup' && session.metadata?.purpose === 'save_card') {
        // Merged away since the card setup started: save it on the kept client.
        const clientId = await resolveMergedClientId(workspaceId, session.metadata?.client_id);
        const setupIntentId = typeof session.setup_intent === 'string'
          ? session.setup_intent : session.setup_intent?.id;
        if (!clientId || !setupIntentId) {
          return ok(res, { received: true, ignored: 'setup metadata incomplete' });
        }
        try {
          const platformKey = platformStripeSecret();
          if (!platformKey) return ok(res, { received: true, ignored: 'no platform secret' });

          // Re-fetch the SetupIntent against the connected acct to
          // get the payment_method id.
          const siHeaders = {
            Authorization: `Bearer ${platformKey}`,
            'Stripe-Account': acctId,
            Accept: 'application/json',
          };
          const siResp = await fetchWithTimeout(
            `https://api.stripe.com/v1/setup_intents/${encodeURIComponent(setupIntentId)}`,
            { headers: siHeaders },
          );
          const si = await siResp.json();
          if (!siResp.ok) {
            return ok(res, { received: true, ignored: 'setup_intent fetch failed' });
          }
          const paymentMethodId = typeof si.payment_method === 'string'
            ? si.payment_method : si.payment_method?.id;
          if (!paymentMethodId) {
            return ok(res, { received: true, ignored: 'no payment_method on setup_intent' });
          }
          const pm = await fetchPaymentMethod({
            secretKey: platformKey, stripeAccount: acctId, paymentMethodId,
          });
          const card = pm.card || {};
          // The card lives on the customer this page was opened for, which
          // for a visitor who was not signed in is a new one made by the
          // page. Keep the two together so later charges name the right pair.
          const setupCustomer = typeof session.customer === 'string' ? session.customer : (session.customer?.id || null);
          await sql`
            UPDATE clients SET
              stripe_customer_id = COALESCE(${setupCustomer}, stripe_customer_id),
              payment_method_id = ${paymentMethodId},
              payment_method_brand = ${card.brand || null},
              payment_method_last4 = ${card.last4 || null},
              payment_method_exp_month = ${card.exp_month || null},
              payment_method_exp_year = ${card.exp_year || null},
              updated_at = NOW()
            WHERE id = ${clientId} AND workspace_id = ${workspaceId}
          `;
          // The card is on file. Saved in setup mode = offered again on
          // payment pages unless told otherwise, and this card is only
          // charged from our own buttons. A card Stripe could not be told
          // about is written down for the operator, never left silent.
          if (!await hideCardFromCheckout({ secretKey: platformKey, stripeAccount: acctId, paymentMethodId, paymentMethod: pm })) {
            await recordWebhookFailure({ source: 'stripe-platform', eventType: CARD_NOT_HIDDEN, message: `${acctId} ${paymentMethodId}: saved card is still offered on payment pages` });
          }
          if (typeof session.customer === 'string') {
            try {
              await setDefaultPaymentMethod({
                secretKey: platformKey, stripeAccount: acctId,
                customerId: session.customer, paymentMethodId,
              });
            } catch { /* non-fatal */ }
          }
          return ok(res, { received: true, marked: 'card-saved' });
        } catch (err) {
          console.error('[stripe-platform] save-card flow failed:', err.message);
          return ok(res, { received: true, ignored: 'save-card error: ' + err.message });
        }
      }

      // Everything else a mode='payment' session can be - invoice, booking
      // deposit, package, program, gift card - goes through the shared
      // fulfilment dispatcher. It fulfils ONLY when payment_status is
      // 'paid'; an ACH Direct Debit session arrives 'unpaid' and is stamped
      // "payment processing" until async_payment_succeeded lands below.
      const result = await fulfillCheckoutSession({ workspaceId, session, creds: platformCreds(acctId) });
      return ok(res, { received: true, ...result });
    }

    // Delayed payment methods (ACH Direct Debit): the debit settled.
    // Same idempotent fulfilment as a paid checkout.session.completed.
    if (event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data?.object || {};
      const eventWorkspaceId = session.metadata?.workspace_id;
      if (eventWorkspaceId && eventWorkspaceId !== workspaceId) {
        return res.status(400).json({ error: 'workspace mismatch' });
      }
      const result = await fulfillCheckoutSession({ workspaceId, session, creds: platformCreds(acctId), settledAsync: true });
      return ok(res, { received: true, ...result });
    }

    // The debit bounced: leave the invoice unpaid, clear "processing",
    // tell the owner and send the client a link to pay again.
    if (event.type === 'checkout.session.async_payment_failed') {
      const session = event.data?.object || {};
      const eventWorkspaceId = session.metadata?.workspace_id;
      if (eventWorkspaceId && eventWorkspaceId !== workspaceId) {
        return res.status(400).json({ error: 'workspace mismatch' });
      }
      // A program paid by bank debit that bounced: the seat (or the use of
      // a code) that was kept for the buyer goes back on sale.
      if (session.metadata?.purpose === 'program') {
        await releaseProgramHolds({ workspaceId, metadata: session.metadata })
          .catch((e) => console.warn('[programs] hold release failed:', e?.message));
      }
      if (!session.metadata?.invoice_id || String(session.metadata.invoice_id).startsWith('bookdep_')) {
        return ok(res, { received: true, ignored: 'async failure outside the invoice flow' });
      }
      const result = await failInvoiceAsyncPayment({ workspaceId, session });
      return ok(res, { received: true, applied: 'invoice-payment-failed', result });
    }

    // payment_intent.succeeded - safety net for invoice payments. Stripe
    // fans a single Checkout payment into checkout.session.completed +
    // payment_intent.succeeded; if the former never lands (webhook
    // misconfigured, transient delivery failure, payment created outside
    // the Checkout flow via chargeOffSession), this branch still marks
    // the invoice paid. markInvoicePaid is idempotent (UPDATE guarded by
    // status<>'paid'), so the duplicate from the pair is a no-op.
    //
    // Booking-deposit PIs (metadata.invoice_id starting 'bookdep_') are
    // skipped here - those flow through checkout.session.completed only.
    if (event.type === 'payment_intent.succeeded') {
      const pi = event.data?.object || {};
      const eventWorkspaceId = pi.metadata?.workspace_id;
      if (eventWorkspaceId && eventWorkspaceId !== workspaceId) {
        return res.status(400).json({ error: 'workspace mismatch' });
      }

      // Order checkout from /site/:handle/checkout. Marks the orders
      // row paid + decrements stock for any tracked products. Same
      // idempotency pattern as the invoice path (UPDATE … WHERE
      // status='pending'); a duplicate event is a no-op.
      if (pi.metadata?.order_id) {
        const { markOrderPaidFromPI } = await import('../_lib/checkoutFulfillment.js');
        const result = await markOrderPaidFromPI({ workspaceId, pi });
        return ok(res, { received: true, ...result });
      }

      // Invoice safety-net path (unchanged).
      const invoiceId = pi.metadata?.invoice_id;
      if (!invoiceId) {
        return ok(res, { received: true, ignored: 'no invoice_id or order_id in metadata' });
      }
      if (invoiceId.startsWith('bookdep_')) {
        return ok(res, { received: true, ignored: 'booking deposit handled via session.completed' });
      }
      const result = await fulfillInvoicePaymentIntent({ workspaceId, pi, creds: platformCreds(acctId) });
      return ok(res, { received: true, applied: 'invoice-paid', result });
    }

    // charge.refunded - a refund issued OUTSIDE Ivy (straight from the
    // Stripe Dashboard, or by Stripe on a dispute). Without this, the
    // invoice stays 'paid' and the owner's revenue numbers overstate.
    // Mirrors api/_lib/refunds.js semantics: refunded_amount is the
    // CUMULATIVE dollars refunded (charge.amount_refunded is cumulative
    // cents, so an absolute set is naturally idempotent - the echo of an
    // Ivy-initiated refund lands on identical values and no-ops).
    if (event.type === 'charge.refunded') {
      const charge = event.data?.object || {};
      const pi = typeof charge.payment_intent === 'string'
        ? charge.payment_intent : charge.payment_intent?.id;
      if (!pi) return ok(res, { received: true, ignored: 'no payment_intent on charge' });

      // Shared with the per-workspace webhook (api/_lib/invoiceRefundSync.js).
      const synced = await applyStripeChargeRefundToInvoice({ workspaceId, charge });
      if (synced === 'not-found') {
        // Purchases with no invoice row. A full refund of a one-time
        // program closes the enrollment so the client's access ends with the
        // money; a refunded gift card is voided and a refunded package
        // cancelled so the money cannot keep being spent. Booking deposits
        // and orders track refunds separately; unmatched charges are
        // acknowledged so Stripe stops retrying.
        const programResult = await revokeProgramPurchaseForRefund({ workspaceId, charge });
        if (programResult !== 'not-found') {
          return ok(res, { received: true, applied: 'program-refund', result: programResult });
        }
        const purchases = await syncRefundToPurchases({ workspaceId, charge });
        return ok(res, { received: true, ...purchases });
      }
      if (synced === 'already') return ok(res, { received: true, ignored: 'refund already recorded' });
      return ok(res, { received: true, applied: 'invoice-refund-synced' });
    }

    // All other event types - quietly accept so Stripe stops retrying.
    return ok(res, { received: true, ignored: event.type });
  } catch (err) {
    // Processing threw after we claimed the event - release the claim so
    // Stripe's retry re-runs the handler rather than getting deduped.
    if (claimedEventId) await releaseProcessed('stripe-platform', claimedEventId);
    await recordWebhookFailure({ source: 'stripe-platform', eventType: eventType || 'processing', message: err.message });
    return serverError(res, err);
  }
}
