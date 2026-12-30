// POST /api/webhooks/billing  (public, signature-verified)
// Ivy-side Stripe webhook - handles the subscription lifecycle for
// workspaces. Verified against IVY_BILLING_WEBHOOK_SECRET (dedicated
// secret for this endpoint URL - Stripe issues a separate signing
// secret per endpoint, so it cannot share STRIPE_WEBHOOK_SECRET with
// the Connect platform webhook at /api/webhooks/stripe-platform).
// Scoped to a single platform Stripe account, NOT the per-workspace
// customer-Stripe (those land in /api/webhooks/stripe/<workspaceId>).
//
// Source of truth for subscription_status - the /api/billing/sync endpoint
// is just race-mitigation for the redirect→webhook gap.
//
// Body parsing disabled because Stripe-Signature is computed over the raw
// bytes; any re-encoding breaks verification.
import { sql } from '../_lib/db.js';
import { readRawBody } from '../_lib/body.js';
import { verifyWebhookSignature, fetchSubscription, platformStripeSecret, billingWebhookSecret, subscriptionPeriodEnd, invoiceSubscriptionId } from '../_lib/stripe.js';
import { mapStripeStatus } from '../_lib/billing.js';
import { attributePayment, monthlyValueCents } from '../_lib/affiliateAttribution.js';
import { markReferralConverted, grantPendingReferralCredits } from '../_lib/referrals.js';
import { markProcessed, releaseProcessed, withEventClaims } from '../_lib/webhookDedup.js';
import {
  notifySubscriptionStarted, notifyUpcomingRenewal,
  notifyPaymentFailed, notifySubscriptionCancelled,
} from '../_lib/subscriptionNotify.js';
import { invalidateOwnerWorkspaceByWorkspaceId } from '../_lib/clientPortal.js';
import { methodNotAllowed, ok, serverError } from '../_lib/json.js';
import { recordWebhookFailure, SIGNATURE_FAILURE } from '../_lib/webhookFailures.js';
import {
  loadBillingRow, classifyIncomingStripeSub, closeConflictsForSubscription, recordTrialClaimForWorkspace,
} from '../_lib/billingGuard.js';

// Stripe statuses that count as "this user is paying us". Trialing is
// excluded - affiliates only earn attribution on real revenue.
const PAYING_STATUSES = new Set(['active', 'past_due']);

export const config = { api: { bodyParser: false } };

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
    const secretKey     = platformStripeSecret();
    const webhookSecret = billingWebhookSecret();
    if (!secretKey || !webhookSecret) {
      return res.status(500).json({ error: 'Ivy Stripe billing is not configured' });
    }

    const rawBody = await readRawBody(req);
    let event;
    try {
      event = verifyWebhookSignature({
        payload: rawBody,
        header: req.headers['stripe-signature'],
        secret: webhookSecret,
      });
    } catch (err) {
      await recordWebhookFailure({ source: 'billing', eventType: SIGNATURE_FAILURE, message: err.message, req });
      return res.status(400).json({ error: `Webhook verification failed: ${err.message}` });
    }
    eventType = event.type;

    // Idempotency. Stripe redelivers events on any non-2xx or timeout;
    // without this, a redelivered invoice.payment_succeeded re-sends
    // owner emails and re-runs referral/affiliate side effects. Dedup
    // by event id BEFORE acting, exactly like every other provider
    // webhook (stripe/[workspaceId], square, paypal, stripe-platform).
    if (!(await markProcessed('billing', event.id, null))) {
      return ok(res, { received: true, deduped: true });
    }
    claimedEventId = event.id;

    switch (event.type) {
      case 'checkout.session.completed':
        await onCheckoutCompleted(event.data.object, secretKey);
        break;

      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        await onSubscriptionChanged(event.data.object, event.type, secretKey);
        break;

      case 'invoice.upcoming':
        await onInvoiceUpcoming(event.data.object);
        break;

      case 'invoice.payment_succeeded':
      case 'invoice.payment_failed':
        await onInvoiceEvent(event.data.object, event.type, secretKey);
        break;

      default:
        // Quietly ack anything else so Stripe stops retrying.
        return ok(res, { received: true, ignored: event.type });
    }
    return ok(res, { received: true });
  } catch (err) {
    // Processing threw after we claimed the event - release the claim so
    // Stripe's retry re-runs the handler rather than getting deduped.
    if (claimedEventId) await releaseProcessed('billing', claimedEventId);
    await recordWebhookFailure({ source: 'billing', eventType: eventType || 'processing', message: err.message });
    return serverError(res, err);
  }
}

// First-time subscribe: workspace_id is in metadata; subscription details
// come either inline (when expanded) or via a follow-up fetch.
async function onCheckoutCompleted(session, secretKey) {
  const workspaceId = session.metadata?.workspace_id;
  if (!workspaceId) return;
  if (session.mode !== 'subscription') return;

  let sub = null;
  if (session.subscription) {
    sub = typeof session.subscription === 'object'
      ? session.subscription
      : await fetchSubscription({ secretKey, subscriptionId: session.subscription });
  }

  const status = sub ? mapStripeStatus(sub.status) : 'active';
  const periodEndSec = subscriptionPeriodEnd(sub);
  const periodEnd = periodEndSec ? new Date(periodEndSec * 1000) : null;
  // A card-backed trial checkout lands as 'trialing' — that's a TRIAL START,
  // not a conversion. Stamp trial_started_at/trial_ends_at and hold
  // converted_at until the trial actually charges (handled in
  // onSubscriptionChanged when status flips to active). A no-trial checkout
  // lands 'active' and converts immediately.
  const isTrialing = status === 'trialing';
  const trialEnd = sub?.trial_end ? new Date(sub.trial_end * 1000) : periodEnd;

  // Double-billing backstop. checkout.js refuses a second plan, but a
  // session opened before the first one completed (or before an Apple
  // purchase) can still be paid. If this workspace already has a live
  // plan, the new subscription is dealt with in resolveExtraStripeSub and
  // the workspace keeps the plan it had: no overwrite, no welcome email.
  if (sub) {
    const verdict = await classifyIncomingStripeSub({
      ws: await loadBillingRow(workspaceId), sub, secretKey, viaCheckout: true,
    });
    if (verdict.action !== 'track') {
      invalidateOwnerWorkspaceByWorkspaceId(workspaceId).catch(() => {});
      return;
    }
  }

  // A completed web checkout is the owner explicitly choosing Stripe
  // billing, so it may reclaim a workspace previously billed via Apple
  // once that Apple plan has ended or stopped renewing (a still-renewing
  // one was caught just above).
  await sql`
    UPDATE workspaces SET
      subscription_status     = ${status},
      subscription_source     = 'stripe',
      stripe_customer_id      = ${session.customer || null},
      stripe_subscription_id  = ${sub?.id || null},
      subscription_period_end = ${periodEnd},
      cancel_at_period_end    = FALSE,
      plan_ending_reminder_sent_at = NULL,
      data_deletion_at = NULL, data_deletion_notice_sent_at = NULL, data_deletion_reminder_sent_at = NULL,
      trial_ends_at    = CASE WHEN ${isTrialing} THEN ${trialEnd} ELSE trial_ends_at END,
      trial_started_at = CASE WHEN ${isTrialing} THEN COALESCE(trial_started_at, NOW()) ELSE trial_started_at END,
      converted_at     = CASE WHEN ${isTrialing} THEN converted_at ELSE COALESCE(converted_at, NOW()) END
    WHERE id = ${workspaceId}
  `;

  if (PAYING_STATUSES.has(status)) {
    await attributePayment({
      workspaceId,
      valueCents: monthlyValueCents(sub),
    }).catch((e) => console.warn('[billing] attribute on checkout failed:', e.message));
  }
  // This person has now had their first-time offer (trial or paid plan);
  // a later account with the same email gets no second trial.
  if (isTrialing || PAYING_STATUSES.has(status)) await recordTrialClaimForWorkspace(workspaceId, 'stripe');

  // Fire-and-forget welcome email to the owner.
  // A trial start charges nothing, so it is told as a trial start (with the
  // date the card will be charged), never as a receipt.
  notifySubscriptionStarted({
    workspaceId,
    periodEnd,
    amountCents: sub?.items?.data?.[0]?.price?.unit_amount,
    paidCents:   isTrialing ? null : (typeof session.amount_total === 'number' ? session.amount_total : null),
    currency:    sub?.items?.data?.[0]?.price?.currency || 'usd',
    interval:    sub?.items?.data?.[0]?.price?.recurring?.interval || null,
    trialEnd:    isTrialing ? trialEnd : null,
  });
  // Bust the ownsWorkspace hot-cache so the next /api/me sees the
  // newly-active subscription instead of a pre-checkout snapshot.
  invalidateOwnerWorkspaceByWorkspaceId(workspaceId).catch(() => {});
}

// Mid-life updates: renewals, plan changes, cancellations. Match by
// stripe_subscription_id since that's stable across the sub's lifetime.
// Fall back to metadata.workspace_id when the row hasn't been linked yet.
async function onSubscriptionChanged(sub, eventType, secretKey) {
  const workspaceId = sub.metadata?.workspace_id || null;
  const status = mapStripeStatus(sub.status);
  // A subscription that ended closes any double-billing case about it.
  if (eventType === 'customer.subscription.deleted' || status === 'cancelled') {
    await closeConflictsForSubscription(sub.id);
  }
  const periodEndSec = subscriptionPeriodEnd(sub);
  const periodEnd = periodEndSec ? new Date(periodEndSec * 1000) : null;
  // Card-backed trial: when Stripe reports the sub as trialing, mirror its
  // trial_end into trial_ends_at so isWorkspaceActive (trialing branch) keeps
  // the workspace unlocked, and stamp trial_started_at once for the funnel.
  const isTrialing = status === 'trialing';
  const trialEnd = sub.trial_end ? new Date(sub.trial_end * 1000) : periodEnd;

  // Conversion = the first time the sub is actually paying (active). For a
  // trial that's the trialing→active flip; for a no-trial sub it's immediate.
  const isActive = status === 'active';
  // Auto-renew turned off in the billing portal: access runs to period end,
  // then Stripe sends subscription.deleted. A fresh active sub clears it.
  const cancelAtEnd = !!sub.cancel_at_period_end && (status === 'active' || status === 'trialing' || status === 'past_due');

  // Try by subscription id first. The subscription_source guard keeps a
  // lifecycle event for a leftover Stripe sub from clobbering the state
  // of a workspace now billed through Apple (RevenueCat owns those rows;
  // only an explicit new web checkout reclaims them - see
  // onCheckoutCompleted).
  const updated = await sql`
    UPDATE workspaces SET
      subscription_status     = ${status},
      subscription_period_end = ${periodEnd},
      cancel_at_period_end    = ${cancelAtEnd},
      plan_ending_reminder_sent_at = CASE WHEN ${cancelAtEnd} THEN plan_ending_reminder_sent_at ELSE NULL END,
      data_deletion_at = CASE WHEN ${isActive || isTrialing} THEN NULL ELSE data_deletion_at END,
      trial_ends_at    = CASE WHEN ${isTrialing} THEN ${trialEnd} ELSE trial_ends_at END,
      trial_started_at = CASE WHEN ${isTrialing} THEN COALESCE(trial_started_at, NOW()) ELSE trial_started_at END,
      converted_at     = CASE WHEN ${isActive} THEN COALESCE(converted_at, NOW()) ELSE converted_at END
    WHERE stripe_subscription_id = ${sub.id}
      AND COALESCE(subscription_source, 'stripe') <> 'apple'
    RETURNING id
  `;
  let resolvedWorkspaceId = updated.rows[0]?.id || null;
  let mayLink = updated.rows.length === 0 && !!workspaceId;
  if (mayLink) {
    // Not the workspace's tracked subscription. Linking it used to be
    // unconditional, so a second subscription silently replaced the first
    // (which kept billing), and a late "deleted" event for an old one could
    // flip a paying workspace to cancelled. Only link it when the workspace
    // has no other live plan.
    const verdict = await classifyIncomingStripeSub({ ws: await loadBillingRow(workspaceId), sub, secretKey });
    mayLink = verdict.action === 'track';
  }
  if (mayLink) {
    const fallback = await sql`
      UPDATE workspaces SET
        subscription_status     = ${status},
        stripe_subscription_id  = ${sub.id},
        stripe_customer_id      = ${sub.customer || null},
        subscription_period_end = ${periodEnd},
        cancel_at_period_end    = ${cancelAtEnd},
      plan_ending_reminder_sent_at = CASE WHEN ${cancelAtEnd} THEN plan_ending_reminder_sent_at ELSE NULL END,
      data_deletion_at = CASE WHEN ${isActive || isTrialing} THEN NULL ELSE data_deletion_at END,
        trial_ends_at    = CASE WHEN ${isTrialing} THEN ${trialEnd} ELSE trial_ends_at END,
        trial_started_at = CASE WHEN ${isTrialing} THEN COALESCE(trial_started_at, NOW()) ELSE trial_started_at END,
        converted_at     = CASE WHEN ${isActive} THEN COALESCE(converted_at, NOW()) ELSE converted_at END
      WHERE id = ${workspaceId}
        AND COALESCE(subscription_source, 'stripe') <> 'apple'
      RETURNING id
    `;
    resolvedWorkspaceId = fallback.rows[0]?.id || null;
  }

  if (resolvedWorkspaceId && PAYING_STATUSES.has(status)) {
    await attributePayment({
      workspaceId: resolvedWorkspaceId,
      valueCents: monthlyValueCents(sub),
    }).catch((e) => console.warn('[billing] attribute on sub change failed:', e.message));
  }
  if (resolvedWorkspaceId && (isTrialing || isActive)) {
    await recordTrialClaimForWorkspace(resolvedWorkspaceId, 'stripe');
  }

  // Cancellation email - fires on customer.subscription.deleted, but
  // Stripe will also send subscription.updated with status 'canceled'
  // when cancel_at_period_end fires. Trigger on either signal.
  if (resolvedWorkspaceId && (eventType === 'customer.subscription.deleted' || status === 'canceled')) {
    notifySubscriptionCancelled({
      workspaceId: resolvedWorkspaceId,
      endsAt: periodEnd,
    });
  }
  if (resolvedWorkspaceId) {
    invalidateOwnerWorkspaceByWorkspaceId(resolvedWorkspaceId).catch(() => {});
  }
}

// Stripe fires `invoice.upcoming` ~3 days before the renewal lands.
// Use it for a heads-up email rather than maintaining a separate cron.
async function onInvoiceUpcoming(invoice) {
  // Under invoice.parent on newer Stripe API versions (stripe.js).
  const subId = invoiceSubscriptionId(invoice);
  if (!subId) return;
  const { rows } = await sql`
    SELECT id FROM workspaces WHERE stripe_subscription_id = ${subId} LIMIT 1
  `;
  const workspaceId = rows[0]?.id;
  if (!workspaceId) return;
  const periodEnd = invoice.next_payment_attempt
    ? new Date(invoice.next_payment_attempt * 1000)
    : (invoice.period_end ? new Date(invoice.period_end * 1000) : null);
  notifyUpcomingRenewal({
    workspaceId,
    periodEnd,
    amountCents: invoice.amount_due,
    currency: invoice.currency || 'usd',
  });
}

// Renewals: invoice.payment_succeeded refreshes period_end and forces
// status back to 'active' (in case we'd flagged past_due). Failures move
// us to past_due so the UI can warn - Stripe's smart retry handles the
// actual recovery without us needing to do anything.
async function onInvoiceEvent(invoice, type, secretKey) {
  // Under invoice.parent on newer Stripe API versions (stripe.js).
  const subId = invoiceSubscriptionId(invoice);
  if (!subId) return;
  const sub = await fetchSubscription({ secretKey, subscriptionId: subId });
  const status = type === 'invoice.payment_failed' ? 'past_due' : mapStripeStatus(sub.status);
  // Stripe marks the $0 invoice that starts a free trial as "paid" and
  // sends invoice.payment_succeeded for it. Only money actually collected
  // counts as a first payment: it stamps converted_at, converts a referral
  // (rewarding the referrer) and attributes affiliate revenue.
  const realPayment = Number(invoice.amount_paid || 0) > 0;
  const periodEndSec = subscriptionPeriodEnd(sub);
  const periodEnd = periodEndSec ? new Date(periodEndSec * 1000) : null;

  // Dunning bookkeeping. On payment_failed: stamp past_due_since on
  // the FIRST failure (subsequent failures during the same outage
  // keep the original timestamp so the grace clock doesn't reset),
  // and bump failed_attempts. On payment_succeeded: clear past_due
  // bookkeeping completely so a recovered subscription leaves no
  // ghosts. The api/cron/subscription-dunning cron reads
  // past_due_since to decide when to suspend.
  // Same Apple guard as onSubscriptionChanged: invoice events for a
  // leftover Stripe sub must not touch a workspace RevenueCat now owns.
  let r;
  if (type === 'invoice.payment_failed') {
    r = await sql`
      UPDATE workspaces SET
        subscription_status     = ${status},
        subscription_period_end = ${periodEnd},
        subscription_past_due_since = COALESCE(subscription_past_due_since, NOW()),
        subscription_failed_attempts = subscription_failed_attempts + 1
      WHERE stripe_subscription_id = ${sub.id}
        AND COALESCE(subscription_source, 'stripe') <> 'apple'
      RETURNING id
    `;
  } else if (type === 'invoice.payment_succeeded') {
    r = await sql`
      UPDATE workspaces SET
        subscription_status         = ${status},
        subscription_period_end     = ${periodEnd},
        subscription_past_due_since = NULL,
        subscription_failed_attempts = 0,
        subscription_suspended_at   = NULL,
        subscription_last_dunning_at = NULL,
        converted_at                = CASE WHEN ${realPayment} THEN COALESCE(converted_at, NOW()) ELSE converted_at END
      WHERE stripe_subscription_id = ${sub.id}
        AND COALESCE(subscription_source, 'stripe') <> 'apple'
      RETURNING id
    `;
  } else {
    r = await sql`
      UPDATE workspaces SET
        subscription_status     = ${status},
        subscription_period_end = ${periodEnd}
      WHERE stripe_subscription_id = ${sub.id}
        AND COALESCE(subscription_source, 'stripe') <> 'apple'
      RETURNING id
    `;
  }

  if (type === 'invoice.payment_succeeded' && realPayment && r.rows[0]?.id) {
    await attributePayment({
      workspaceId: r.rows[0].id,
      valueCents: monthlyValueCents(sub),
    }).catch((e) => console.warn('[billing] attribute on invoice success failed:', e.message));

    // Referral program. The owner of this workspace just paid, so:
    //   1. If THEY were referred, mark their referral converted (and
    //      reward their referrer if that referrer is active).
    //   2. Sweep any of THEIR OWN pending referral rewards - referrals
    //      that converted while this owner wasn't yet active now get
    //      their free-month credit applied.
    const ownerId = sub.metadata?.user_id
      || (await sql`SELECT owner_id FROM workspaces WHERE id = ${r.rows[0].id}`).rows[0]?.owner_id;
    if (ownerId) {
      await markReferralConverted(ownerId)
        .catch((e) => console.warn('[billing] referral convert failed:', e.message));
      await grantPendingReferralCredits(ownerId)
        .catch((e) => console.warn('[billing] referral sweep failed:', e.message));
    }
  }

  if (type === 'invoice.payment_failed' && r.rows[0]?.id) {
    notifyPaymentFailed({
      workspaceId: r.rows[0].id,
      amountCents: invoice.amount_due,
      currency: invoice.currency || 'usd',
      nextAttemptAt: invoice.next_payment_attempt
        ? new Date(invoice.next_payment_attempt * 1000) : null,
    });
  }
  if (r.rows[0]?.id) {
    invalidateOwnerWorkspaceByWorkspaceId(r.rows[0].id).catch(() => {});
  }
}
