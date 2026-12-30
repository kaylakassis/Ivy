// POST /api/billing/revenuecat-webhook  (public, signed)
//
// Source of truth for iOS in-app subscription state, the same role
// /api/webhooks/billing.js plays for Stripe. RevenueCat is the SDK +
// receipt-validation layer in front of Apple's StoreKit; it consumes
// Apple's App Store Server Notifications V2 and forwards a clean,
// provider-agnostic event to this endpoint.
//
// We're not the receipt validator and we're not parsing Apple's notify
// payload - RevenueCat does both. We just trust their signed event and
// flip the workspace's subscription state.
//
// Auth: shared-secret bearer header (REVENUECAT_WEBHOOK_SECRET). RC lets
// you set an arbitrary Authorization header on every webhook delivery
// (Project Settings → Integrations → Webhooks → Authorization header).
// Constant-time compared; no signature trick because RC doesn't publish
// an HMAC scheme - bearer is what they offer.
//
// Event types we care about (RC docs:
// https://www.revenuecat.com/docs/webhooks/webhooks-overview):
//   INITIAL_PURCHASE       → first paid txn for a customer
//   RENEWAL                → auto-renewed
//   PRODUCT_CHANGE         → upgrade/downgrade (monthly ↔ yearly)
//   CANCELLATION           → user turned auto-renew off (still entitled
//                            until period_end)
//   EXPIRATION             → period_end passed without renewal
//   BILLING_ISSUE          → renewal payment failed
//   UNCANCELLATION         → user re-enabled auto-renew before expiration
//   SUBSCRIBER_ALIAS       → identity merge (ignore - we use stable workspace id)
//
// We mirror these to the same workspaces.subscription_status enum
// Stripe uses, so the rest of the app (paywall, dunning, owner
// notifications) doesn't need to know about Apple at all. The
// 'subscription_source' column distinguishes Apple-billed workspaces
// from Stripe-billed ones for the few code paths that DO care (the
// Cancel button deep-links to Apple Settings instead of Stripe portal;
// renewal price comes from the App Store product instead of Stripe).
import { sql } from '../_lib/db.js';
import { readRawBody } from '../_lib/body.js';
import { markProcessed, releaseProcessed, withEventClaims } from '../_lib/webhookDedup.js';
import {
  notifySubscriptionStarted,
  notifyPaymentFailed,
  notifySubscriptionCancelled,
} from '../_lib/subscriptionNotify.js';
import { invalidateOwnerWorkspaceByWorkspaceId } from '../_lib/clientPortal.js';
import { methodNotAllowed, ok, serverError } from '../_lib/json.js';
import { recordWebhookFailure, SIGNATURE_FAILURE } from '../_lib/webhookFailures.js';
import {
  markReferralConverted, grantPendingReferralCredits, applyBankedAppleWeeks,
} from '../_lib/referrals.js';
import { platformStripeSecret } from '../_lib/stripe.js';
import {
  stripeBillingOnFile, stripePlanRunning, resolveExtraStripeSub, recordTrialClaimForWorkspace,
} from '../_lib/billingGuard.js';
import { IAP_KEY_RE, UUID_RE, legacyIapIdsOff, raiseUnprovenApplePurchase } from '../_lib/iapIdentity.js';
import crypto from 'node:crypto';

export const config = { api: { bodyParser: false } };

// Constant-time bearer compare. Falls back to direct string compare if
// the lengths differ - timingSafeEqual throws on length mismatch, and
// we don't want a length-leak from the throw path.
function bearerOk(header, secret) {
  if (!header || !secret) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header);
  const provided = m ? m[1] : header;
  if (provided.length !== secret.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
}

// Map RC event types to our subscription_status. RC's `type` is on
// event.event.type; the SAME event may carry an expiration timestamp
// (event.event.expiration_at_ms) that determines if the entitlement is
// still active - we honor that for CANCELLATION (user turned off
// auto-renew, but still has the paid period).
function statusForEvent(eventType, expirationMs, nowMs) {
  switch (eventType) {
    case 'INITIAL_PURCHASE':
    case 'RENEWAL':
    case 'PRODUCT_CHANGE':
    case 'UNCANCELLATION':
      return 'active';
    case 'CANCELLATION':
      // Auto-renew is off, but the user paid for the current period and
      // keeps access until expiration. Stay 'active' until EXPIRATION.
      if (expirationMs && expirationMs > nowMs) return 'active';
      return 'cancelled';
    case 'EXPIRATION':
      return 'cancelled';
    case 'BILLING_ISSUE':
      return 'past_due';
    default:
      return null;
  }
}

// Does this event represent the subscriber's FIRST real charge? RevenueCat
// marks the renewal that ends a free trial with is_trial_conversion: true,
// and a purchase with no trial arrives as INITIAL_PURCHASE with period_type
// NORMAL. As a safety net, a NORMAL renewal for an owner whose referral has
// not converted yet also counts when their trial started earlier, so a
// missing flag cannot lose the reward. markReferralConverted itself no-ops
// once converted_at is set, so over-calling is harmless.
async function isReferralConversion(event, prev) {
  if (event.type === 'INITIAL_PURCHASE') return true;
  if (event.type !== 'RENEWAL') return false;
  if (event.is_trial_conversion === true) return true;
  const { rows } = await sql`
    SELECT 1 FROM referrals
     WHERE referred_user_id = ${prev.owner_id} AND converted_at IS NULL
     LIMIT 1
  `;
  if (rows.length === 0) return false;
  const trialStart = prev.trial_started_at ? new Date(prev.trial_started_at).getTime() : null;
  return trialStart == null || trialStart < Date.now();
}

// Wrapped so the event claim is stamped complete only once this returns
// (api/_lib/webhookDedup.js).
export default withEventClaims(handler);
async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  let claimedEventId = null;
  let eventType = null;
  try {
    const secret = process.env.REVENUECAT_WEBHOOK_SECRET;
    if (!secret) {
      // Misconfigured: refuse rather than silently accept unsigned events.
      return res.status(500).json({ error: 'RevenueCat webhook not configured' });
    }
    if (!bearerOk(req.headers.authorization, secret)) {
      await recordWebhookFailure({ source: 'revenuecat', eventType: SIGNATURE_FAILURE, message: 'Invalid webhook authorization', req });
      return res.status(401).json({ error: 'Invalid webhook authorization' });
    }

    const rawBody = await readRawBody(req);
    let body;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'Invalid JSON' });
    }
    const event = body?.event;
    if (!event?.id || !event?.type) {
      return res.status(400).json({ error: 'Missing event.id or event.type' });
    }

    // Sandbox (TestFlight, Xcode, and Apple's own App Review) purchases.
    // App Review buys in the sandbox and expects the app to unlock, so these
    // still apply, but only to a workspace its owner identified from the
    // app (the binding check below), never count as a paid conversion, and
    // never trigger referral rewards. Apple's sandbox subscriptions lapse
    // on their own within hours, and the EXPIRATION event closes access.
    // REVENUECAT_BLOCK_SANDBOX=1 ignores them completely.
    const isSandbox = !!event.environment && String(event.environment).toUpperCase() !== 'PRODUCTION';
    if (isSandbox && process.env.REVENUECAT_BLOCK_SANDBOX === '1') {
      return ok(res, { received: true, ignored: 'sandbox' });
    }

    // Dedup - RC retries on non-2xx with the same event.id.
    if (!(await markProcessed('revenuecat', event.id, null))) {
      return ok(res, { received: true, deduped: true });
    }
    claimedEventId = event.id;
    eventType = event.type;

    // Which business? From 1.0.8 the app files purchases under the
    // business's secret purchase id; up to 1.0.7 under the business's own
    // id (api/_lib/iapIdentity.js). RC surfaces the id as app_user_id.
    const appUserId = event.app_user_id ? String(event.app_user_id) : '';
    if (!appUserId) {
      // No workspace to flip - accept but no-op so RC doesn't retry.
      return ok(res, { received: true, noop: 'no app_user_id' });
    }

    const expirationMs = event.expiration_at_ms || null;
    const nowMs = Date.now();
    const nextStatus = statusForEvent(event.type, expirationMs, nowMs);
    if (!nextStatus) {
      // SUBSCRIBER_ALIAS, TEST, TRANSFER, etc. - accept silently.
      return ok(res, { received: true, ignored: event.type });
    }

    // Load the current workspace state so we can decide whether this is
    // a first-time conversion (stamp converted_at) and whether to fire
    // the started-email side effect.
    // The secret id first. RC can report a customer under an earlier id
    // of theirs with the current one among the aliases, so all three
    // places are read; only a value shaped like a secret id is looked up.
    const keys = [...new Set([appUserId, event.original_app_user_id, ...(Array.isArray(event.aliases) ? event.aliases : [])]
      .map((v) => String(v || '')).filter((v) => IAP_KEY_RE.test(v)))];
    const COLUMNS = `id, owner_id, subscription_status, converted_at, trial_started_at, trial_ends_at,
             subscription_source, stripe_customer_id, stripe_subscription_id,
             subscription_period_end, cancel_at_period_end,
             revenuecat_user_id, apple_original_transaction_id, iap_customer_key, apple_txn_proof`;
    let existingRows = [];
    let viaKey = false;
    if (keys.length) {
      existingRows = (await sql.query(`SELECT ${COLUMNS} FROM workspaces WHERE iap_customer_key = ANY($1::text[]) LIMIT 2`, [keys])).rows;
      // Two businesses in one customer's ids cannot be told apart: neither.
      if (existingRows.length > 1) existingRows = [];
      viaKey = existingRows.length === 1;
    }
    if (!viaKey && UUID_RE.test(appUserId)) {
      existingRows = (await sql.query(`SELECT ${COLUMNS} FROM workspaces WHERE id = $1`, [appUserId])).rows;
    }
    if (existingRows.length === 0) {
      return ok(res, { received: true, noop: 'no workspace' });
    }
    const prev = existingRows[0];
    const workspaceId = String(prev.id);

    // The app_user_id is whatever the RevenueCat SDK was told. Only honour
    // it for a workspace whose OWNER identified it from inside the app
    // (POST /api/billing/iap-identify stamps revenuecat_user_id), or whose
    // Apple subscription we already know by its original transaction id.
    // Otherwise anyone who can call the RC SDK with a guessed workspace id
    // could flip (or expire) somebody else's subscription. Recorded as a
    // webhook failure so ops sees it; 200 so RC does not retry forever.
    // An event under the business's secret id needs none of that: only the
    // owner's signed-in app was ever given the id.
    const eventTxn = event.original_transaction_id ? String(event.original_transaction_id) : null;
    const bound = viaKey
      || (prev.revenuecat_user_id && prev.revenuecat_user_id === String(workspaceId))
      || (prev.apple_original_transaction_id && eventTxn && prev.apple_original_transaction_id === eventTxn);
    if (!bound) {
      await recordWebhookFailure({
        source: 'revenuecat', eventType: 'unbound',
        message: `${event.type} ${event.id} for app_user_id ${workspaceId} ignored: workspace has not identified this RevenueCat customer`,
      });
      return ok(res, { received: true, ignored: 'unbound app_user_id' });
    }

    // Which purchase is this event about? Identifying the workspace from
    // the app only says "this owner uses the iPhone app"; it does not say
    // every Apple purchase filed under that workspace id is theirs. The id
    // is not a secret, and anyone can attach a purchase of their own to it
    // through the RevenueCat SDK. So once a workspace holds an Apple
    // purchase that is still running, events about a DIFFERENT purchase are
    // ignored: before this, a stranger's purchase lapsing (or being
    // refunded) cancelled the owner's own paid plan, and a stranger's
    // purchase could take the place of the owner's and collect their free
    // referral weeks. A different purchase is taken up only when it GRANTS
    // access and the stored one is no longer running: the owner bought
    // again with another Apple ID, or restored a purchase onto this
    // workspace. Events that carry no purchase id are judged as before.
    const storedTxn = prev.apple_original_transaction_id ? String(prev.apple_original_transaction_id) : null;
    const sameStored = !!storedTxn && !!eventTxn && storedTxn === eventTxn;
    // Is the purchase this business holds known to be its owner's? Yes
    // when it came under the secret id, and (nothing better is known) when
    // it was stored before proofs were recorded. And this event: yes when
    // it came under the secret id, or is about such a purchase.
    const storedProven = prev.apple_txn_proof !== 'legacy';
    const eventProven = viaKey || (sameStored && storedProven);
    const GRANT_TYPES = ['INITIAL_PURCHASE', 'RENEWAL', 'PRODUCT_CHANGE', 'UNCANCELLATION'];
    const grantsNow = nextStatus === 'active' && GRANT_TYPES.includes(event.type);

    // A purchase the business does not already hold, filed under its plain
    // id, for a business whose owner uses an app that proves its purchases
    // (or with the old way switched off for everyone). The owner's own app
    // would have used the secret id, and an older app of theirs is stopped
    // before it sells (api/billing/iap-identify.js). So this is not applied.
    // It is raised for a person to look at, once per purchase: if it does
    // turn out to be the owner's, from a very old app version, they are
    // owed the time they paid for.
    if (!viaKey && !sameStored && (eventTxn || grantsNow) && (prev.iap_customer_key || legacyIapIdsOff())) {
      await recordWebhookFailure({
        source: 'revenuecat', eventType: 'unproven_purchase',
        message: `${event.type} ${event.id} for app_user_id ${workspaceId} not applied: filed under the plain business id, and this business proves its purchases`,
      });
      if (grantsNow && !isSandbox && eventTxn) {
        await raiseUnprovenApplePurchase({
          workspaceId, txn: eventTxn,
          note: 'Nothing was changed for this business. If the owner says the purchase is theirs (a very old app version), give them the time they paid for and ask them to update the app.',
        });
      }
      return ok(res, { received: true, ignored: 'unproven purchase' });
    }

    if (storedTxn && eventTxn && storedTxn !== eventTxn) {
      const periodEndMs = prev.subscription_period_end ? new Date(prev.subscription_period_end).getTime() : null;
      // past_due counts as running: Apple is still retrying the card on
      // the stored purchase, and its own RENEWAL or EXPIRATION settles it.
      const storedRunning = prev.subscription_source === 'apple'
        && (prev.subscription_status === 'past_due'
          || (prev.subscription_status === 'active' && !!periodEndMs && periodEndMs > nowMs));
      const grants = grantsNow;
      // The one case a running purchase gives way: the owner's own app
      // bought (secret id) while the business holds an unproven purchase.
      // Otherwise a stranger's purchase, filed first, would shut the
      // owner's own out for as long as the stranger kept paying.
      // Real purchases only: a test purchase never takes a real one's place.
      const provenReplacesUnproven = viaKey && grants && !storedProven && !isSandbox;
      if (!provenReplacesUnproven && (storedRunning || !grants)) {
        await recordWebhookFailure({
          source: 'revenuecat', eventType: 'other_purchase',
          message: `${event.type} ${event.id} for app_user_id ${workspaceId} ignored: it is about a different Apple purchase than the one this workspace holds`,
        });
        return ok(res, { received: true, ignored: 'different purchase' });
      }
    }

    // A workspace that pays through Stripe on the web must never be knocked
    // out by Apple. Someone can start an Apple trial, let it lapse, then
    // subscribe on the web; the Apple EXPIRATION that arrives later would
    // otherwise flip their paid workspace to expired on both web and phone.
    // Apple events that GRANT access still apply (the owner chose to pay
    // through Apple as well); only downgrades are ignored.
    const stripeBilled = prev.subscription_source === 'stripe' && !!prev.stripe_customer_id
      && ['active', 'trialing', 'past_due'].includes(prev.subscription_status);
    if (stripeBilled && nextStatus !== 'active') {
      return ok(res, { received: true, ignored: event.type, reason: 'stripe-billed' });
    }
    // Nor may a test purchase move it over to Apple: no money changes hands
    // in the sandbox, and once the workspace reads as Apple-billed the test
    // purchase lapsing (minutes later) would close a plan that is paid for
    // on the web. The app never sells to a web payer in the first place
    // (api/billing/iap-identify.js), so App Review is not affected.
    if (stripeBilled && isSandbox) {
      return ok(res, { received: true, ignored: 'sandbox', reason: 'stripe-billed' });
    }

    // Apple just took (or renewed) a payment for a workspace that still has
    // a web plan on file: both would keep charging. iap-identify now stops
    // the app from selling Apple to a web payer, but older app builds and
    // purchases started before the web plan can still get here. Apple's
    // charge cannot be undone from our side, so the web plan is the one
    // stopped: cancelled at once if it never took money (a card trial),
    // otherwise renewal turned off and the case raised for a refund
    // decision. Real purchases only, never sandbox. Best-effort: the Apple
    // state below is applied either way.
    const grantsAccess = grantsNow;
    // That is only done on the owner's word, and an unproven purchase is
    // not the owner's word: anyone could stop a business's web plan this
    // way, move it to "Apple", then let the purchase lapse and close the
    // business. With a web plan running, an unproven purchase changes
    // nothing: the plan stays as it is and the purchase is raised for a
    // person to look at. (An app from 1.0.7 on never sells to a web payer
    // in the first place.)
    // Whatever the event says: a CANCELLATION with time left reads as
    // "active" without being a purchase, and applying it would move the
    // business to Apple just the same, for the later EXPIRATION to close.
    if (!eventProven && stripePlanRunning(prev)) {
      await recordWebhookFailure({
        source: 'revenuecat', eventType: 'unproven_purchase',
        message: `${event.type} ${event.id} for app_user_id ${workspaceId} not applied: unproven Apple purchase while the web plan is running`,
      });
      if (grantsAccess && !isSandbox && eventTxn) {
        await raiseUnprovenApplePurchase({
          workspaceId, txn: eventTxn, keptRef: prev.stripe_subscription_id || null,
          note: 'The web plan was left running and nothing was changed. If the owner says the Apple purchase is theirs, they are paying twice: help them cancel one and refund the overlap.',
        });
      }
      return ok(res, { received: true, ignored: 'unproven purchase', reason: 'stripe-billed' });
    }
    if (!isSandbox && grantsAccess && stripeBillingOnFile(prev) && !prev.cancel_at_period_end) {
      const secretKey = platformStripeSecret();
      if (secretKey) {
        try {
          await resolveExtraStripeSub({
            workspaceId, kind: 'apple_and_stripe',
            keptRef: eventTxn ? `apple:${eventTxn}` : 'apple',
            extraSubId: prev.stripe_subscription_id, secretKey,
            note: 'An Apple subscription was bought while the web plan was still running.',
          });
        } catch (conflictErr) {
          console.error('[revenuecat-webhook] double-billing check failed:', conflictErr?.message);
        }
      }
    }

    const periodEnd = expirationMs ? new Date(expirationMs) : null;
    const productId = event.product_id || null;
    const originalTxn = event.original_transaction_id || null;

    // How the purchase now stored is tied to the business.
    const proofChange = viaKey && eventTxn ? 'key' : (!eventTxn || sameStored ? null : 'legacy');

    // Apple intro free-trial vs a real paid period. RevenueCat tags the event
    // with period_type ('TRIAL' / 'INTRO' / 'NORMAL'). The trial START is the
    // INITIAL_PURCHASE in a trial period; the CONVERSION is the first real
    // (non-trial) paid period (the RENEWAL after the trial, or an immediate
    // no-trial purchase).
    const periodType = String(event.period_type || '').toUpperCase();
    const isTrialPeriod = periodType === 'TRIAL' || periodType === 'INTRO';
    const shouldStampTrialStart = event.type === 'INITIAL_PURCHASE' && isTrialPeriod;

    // First real paid period → stamp converted_at once. Subsequent renewals
    // keep the original stamp so funnel metrics don't drift.
    const shouldStampConverted = !isSandbox && !prev.converted_at && nextStatus === 'active' && !isTrialPeriod;

    await sql`
      UPDATE workspaces
         SET subscription_status     = ${nextStatus},
             subscription_source     = 'apple',
             revenuecat_user_id      = ${workspaceId},
             apple_product_id        = COALESCE(${productId}, apple_product_id),
             apple_original_transaction_id = COALESCE(${originalTxn}, apple_original_transaction_id),
             apple_txn_proof         = COALESCE(${proofChange}, apple_txn_proof),
             subscription_period_end = ${periodEnd},
             cancel_at_period_end = CASE
               WHEN ${event.type === 'CANCELLATION'} THEN TRUE
               WHEN ${['UNCANCELLATION', 'RENEWAL', 'INITIAL_PURCHASE', 'PRODUCT_CHANGE'].includes(event.type)} THEN FALSE
               ELSE cancel_at_period_end
             END,
             plan_ending_reminder_sent_at = CASE
               WHEN ${['UNCANCELLATION', 'RENEWAL', 'INITIAL_PURCHASE', 'PRODUCT_CHANGE'].includes(event.type)} THEN NULL
               ELSE plan_ending_reminder_sent_at
             END,
             data_deletion_at = CASE WHEN ${nextStatus} IN ('active', 'trialing') THEN NULL ELSE data_deletion_at END,
             subscription_past_due_since = CASE
               WHEN ${nextStatus} = 'past_due' AND subscription_past_due_since IS NULL
                 THEN NOW()
               WHEN ${nextStatus} <> 'past_due'
                 THEN NULL
               ELSE subscription_past_due_since
             END,
             trial_started_at = CASE
               WHEN ${shouldStampTrialStart} THEN COALESCE(trial_started_at, NOW())
               ELSE trial_started_at
             END,
             converted_at = CASE
               WHEN ${shouldStampConverted} THEN NOW()
               ELSE converted_at
             END
       WHERE id = ${workspaceId}
    `;

    // First-time offer used (Apple trial or first paid period): no second
    // free trial on the web for this person, even on a new account.
    if (!isSandbox && (shouldStampTrialStart || shouldStampConverted)) {
      await recordTrialClaimForWorkspace(workspaceId, 'apple');
    }

    // Owner-facing notifications. Mirror the Stripe webhook's behavior
    // so iOS-billed owners get the same emails web-billed owners do.
    try {
      // Apple price is in microdollars on event.price_in_purchased_currency
      // (or price * 1e6 on some product types). Multiply to cents for our
      // notify helpers; they format from cents + currency.
      const amountCents = Number.isFinite(event.price)
        ? Math.round(event.price * 100)
        : null;
      const currency = event.currency || 'USD';
      if (event.type === 'INITIAL_PURCHASE') {
        await notifySubscriptionStarted({ workspaceId, periodEnd, amountCents, currency });
      } else if (event.type === 'BILLING_ISSUE') {
        await notifyPaymentFailed({ workspaceId, amountCents, currency, nextAttemptAt: null });
      } else if (event.type === 'CANCELLATION' && nextStatus === 'active') {
        // Auto-renew turned off with time left: say so now, with the date.
        await notifySubscriptionCancelled({ workspaceId, endsAt: periodEnd });
      } else if (event.type === 'EXPIRATION' && !prev.cancel_at_period_end) {
        // Lapsed without a prior cancellation notice (billing failure ran
        // out, or RC never sent CANCELLATION): tell them now.
        await notifySubscriptionCancelled({ workspaceId, endsAt: null });
      }
    } catch (notifyErr) {
      // Don't fail the webhook over a side-effect; RC would retry the
      // whole event and we'd re-flip status (idempotent) AND re-email.
      console.warn('[revenuecat-webhook] notify failed:', notifyErr?.message);
    }

    // Referral program, mirroring the Stripe webhook. The owner just paid
    // through Apple, so:
    //   1. If THEY were referred and this is their first real charge
    //      (trial converted, or a no-trial purchase), mark the referral
    //      converted: that rewards their referrer and gives them their
    //      own welcome week.
    //   2. Sweep THEIR OWN pending rewards (referrals that converted while
    //      they were still on trial) and any banked Apple weeks, since a
    //      renewal is exactly when an extension slot may have reopened.
    // All of it is best-effort: a referral hiccup must never fail the
    // webhook, or RevenueCat would retry and we would re-run the status flip.
    if (!isSandbox && nextStatus === 'active' && !isTrialPeriod
        && (event.type === 'INITIAL_PURCHASE' || event.type === 'RENEWAL')) {
      try {
        const convert = await isReferralConversion(event, prev);
        if (convert) await markReferralConverted(prev.owner_id);
        if (event.type === 'RENEWAL' || convert) {
          await grantPendingReferralCredits(prev.owner_id);
          await applyBankedAppleWeeks(workspaceId);
        }
      } catch (refErr) {
        console.warn('[revenuecat-webhook] referral side effect failed:', refErr?.message);
      }
    }

    // Bust the ownsWorkspace hot-cache so the iOS app's next /api/me
    // refresh sees the new subscription state immediately (no 30s
    // delay between StoreKit purchase and the wall dropping).
    invalidateOwnerWorkspaceByWorkspaceId(workspaceId).catch(() => {});

    return ok(res, { received: true, type: event.type, status: nextStatus });
  } catch (err) {
    // Release dedup so RC's retry actually re-runs us instead of being
    // short-circuited by the marker we set above. Same pattern as the
    // Stripe webhook.
    if (claimedEventId) {
      await releaseProcessed('revenuecat', claimedEventId).catch(() => {});
    }
    await recordWebhookFailure({ source: 'revenuecat', eventType: eventType || 'processing', message: err.message });
    return serverError(res, err);
  }
}
