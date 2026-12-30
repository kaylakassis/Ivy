// POST /api/billing/sync   body: { sessionId? }
// Race-mitigation for the gap between Stripe Checkout success redirect and
// the webhook arriving. The frontend hits this on success-page mount; we
// fetch the session (or the workspace's known subscription) directly from
// Stripe and update the workspaces row so the Paywall dismisses
// immediately, even if the webhook hasn't landed yet.
//
// Idempotent: writes the same fields the webhook would, with WHERE clauses
// that only mutate when the new state is actually newer.
import { sql } from '../_lib/db.js';
import { readBody } from '../_lib/body.js';
import { requireUser, ensureWorkspace } from '../_lib/auth.js';
import { requireSameOrigin } from '../_lib/security.js';
import { fetchCheckoutSession, fetchSubscription, platformStripeSecret, subscriptionPeriodEnd } from '../_lib/stripe.js';
import { mapStripeStatus } from '../_lib/billing.js';
import { attributePayment, monthlyValueCents } from '../_lib/affiliateAttribution.js';
import { evictWorkspaceGateCache } from '../_lib/workspaceGate.js';
import { invalidateOwnerWorkspace } from '../_lib/clientPortal.js';
import { badRequest, methodNotAllowed, ok, serverError } from '../_lib/json.js';
import { loadBillingRow, classifyIncomingStripeSub, recordTrialClaimForWorkspace } from '../_lib/billingGuard.js';

const PAYING_STATUSES = new Set(['active', 'past_due']);
const LIVE_AFTER_CHECKOUT = new Set(['trialing', 'active', 'past_due']);

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const secretKey = platformStripeSecret();
    if (!secretKey) return badRequest(res, 'Subscription billing is not configured.');

    const user = await requireUser(req, res);
    if (!user) return;
    const workspaceId = await ensureWorkspace(user.id);

    const body = await readBody(req);
    let sessionId = body.sessionId ? String(body.sessionId) : null;
    let viaLatest = false;
    // The iPhone app finishes checkout in the phone's browser and never
    // sees the session id, so it asks about "the checkout I last started".
    // That id is the one this workspace's own checkout call stored.
    if (!sessionId && body.latestCheckout === true) {
      const last = await sql`SELECT billing_checkout_session_id FROM workspaces WHERE id = ${workspaceId}`;
      sessionId = last.rows[0]?.billing_checkout_session_id || null;
      viaLatest = !!sessionId;
      if (!sessionId) return ok(res, { synced: false, reason: 'no checkout started' });
    }

    let customerId = null;
    let subscription = null;

    if (sessionId) {
      const session = await fetchCheckoutSession({ secretKey, sessionId });
      // Defensive: the session must belong to this workspace. Stripe lets
      // anyone with a session id query it via their secret key, but we
      // refuse to apply changes meant for someone else's workspace.
      if (session.metadata?.workspace_id !== workspaceId) {
        return badRequest(res, 'Session does not belong to this workspace.');
      }
      customerId = session.customer || null;
      subscription = typeof session.subscription === 'object'
        ? session.subscription
        : (session.subscription ? await fetchSubscription({ secretKey, subscriptionId: session.subscription }) : null);
      // "The checkout I last started" may be one that was abandoned, or an
      // old one whose plan has since ended. Only a checkout that completed
      // and whose plan is live right now may change anything: otherwise a
      // stale web checkout could overwrite a plan the owner is paying for
      // another way (an Apple subscription, say).
      if (viaLatest && !(session.status === 'complete' && subscription && LIVE_AFTER_CHECKOUT.has(subscription.status))) {
        return ok(res, { synced: false, reason: 'checkout not finished' });
      }
    } else {
      // No session id supplied - fall back to the workspace's stored
      // subscription id and re-fetch it.
      const { rows } = await sql`
        SELECT stripe_customer_id, stripe_subscription_id FROM workspaces WHERE id = ${workspaceId}
      `;
      customerId = rows[0]?.stripe_customer_id || null;
      const subId = rows[0]?.stripe_subscription_id;
      if (subId) subscription = await fetchSubscription({ secretKey, subscriptionId: subId });
    }

    if (!subscription) {
      return ok(res, { synced: false, reason: 'no subscription found' });
    }

    // Same double-billing backstop as the webhook: a checkout that
    // completed while another plan was live must not replace it here.
    if (sessionId) {
      const verdict = await classifyIncomingStripeSub({
        ws: await loadBillingRow(workspaceId), sub: subscription, secretKey, viaCheckout: true,
      });
      if (verdict.action !== 'track') {
        evictWorkspaceGateCache(workspaceId);
        invalidateOwnerWorkspace(user.id);
        return ok(res, { synced: false, reason: 'already subscribed', duplicate: true });
      }
    }

    const mapped = mapStripeStatus(subscription.status);
    const periodEndSec = subscriptionPeriodEnd(subscription);
    const periodEnd = periodEndSec ? new Date(periodEndSec * 1000) : null;
    // Card-backed trial: mirror Stripe's trial_end into trial_ends_at,
    // exactly like the billing webhook does. Without this, sync set
    // status='trialing' while trial_ends_at stayed NULL - and
    // isWorkspaceActive's trialing branch (trial_ends_at > now) still
    // failed, so a user who JUST subscribed kept seeing the paywall.
    const isTrialing = mapped === 'trialing';
    const trialEnd = subscription.trial_end
      ? new Date(subscription.trial_end * 1000)
      : periodEnd;

    // Apple guard: a fresh checkout session (sessionId path) is the owner
    // explicitly choosing Stripe billing, so it reclaims the workspace from
    // Apple/RevenueCat. The stored-subscription fallback must NOT clobber
    // an Apple-billed workspace with stale Stripe state.
    const isFreshCheckout = !!sessionId;
    await sql`
      UPDATE workspaces SET
        subscription_status     = ${mapped},
        subscription_source     = CASE WHEN ${isFreshCheckout} THEN 'stripe' ELSE subscription_source END,
        stripe_customer_id      = ${customerId},
        stripe_subscription_id  = ${subscription.id},
        subscription_period_end = ${periodEnd},
        trial_ends_at            = CASE WHEN ${isTrialing} THEN ${trialEnd} ELSE trial_ends_at END,
        -- Funnel: stamp the first conversion. COALESCE keeps the
        -- original timestamp on every subsequent sync so we measure
        -- FIRST-paying-time, not most-recent-renewal.
        converted_at            = CASE
          WHEN ${mapped} IN ('active', 'past_due')
          THEN COALESCE(converted_at, NOW())
          ELSE converted_at
        END
      WHERE id = ${workspaceId}
        AND (${isFreshCheckout} OR COALESCE(subscription_source, 'stripe') <> 'apple')
    `;
    if (isTrialing || PAYING_STATUSES.has(mapped)) await recordTrialClaimForWorkspace(workspaceId, 'stripe');
    if (PAYING_STATUSES.has(mapped)) {
      await attributePayment({
        workspaceId,
        valueCents: monthlyValueCents(subscription),
      }).catch((e) => console.warn('[billing/sync] attribute failed:', e.message));
    }
    // Drop the per-lambda positive cache so the very next gated
    // request sees the fresh paying state, not a pre-checkout snapshot.
    // No-op when the cache is empty. Also drop the ownsWorkspace
    // hot-cache for the same reason: the immediate /api/me refresh
    // after Stripe redirect must see the workspace as paying or the
    // paywall will flash back on for a TTL window after a successful
    // checkout.
    evictWorkspaceGateCache(workspaceId);
    invalidateOwnerWorkspace(user.id);
    return ok(res, {
      synced: true,
      status: mapped,
      periodEnd: periodEnd ? periodEnd.toISOString() : null,
    });
  } catch (err) {
    return serverError(res, err);
  }
}
