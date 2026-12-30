// POST /api/billing/iap-identify
//
// The iOS app calls this right after the RevenueCat SDK's logIn so the
// server knows the owner really did identify THIS workspace as their
// RevenueCat customer (appUserID == workspace id). The RevenueCat webhook
// (api/billing/revenuecat-webhook.js) only applies an event whose
// app_user_id matches a workspace stamped here (or whose Apple original
// transaction id we already know), so an event for a guessed workspace id
// cannot flip somebody else's subscription.
//
// That check is all an app up to 1.0.7 can offer, and it is weak: the
// workspace id is not a secret. From 1.0.8 the app sends { v: 2 } and is
// given the business's secret purchase id to use instead (see
// api/_lib/iapIdentity.js); it asks before it identifies itself to
// RevenueCat, so a refusal here leaves it with nothing to buy under.
//
// Owner-only: helper accounts own no workspace and get the usual 403.
// Idempotent: re-stamping the same id is a no-op.
//
// Web payers are refused (409, code 'billed_on_web'): every in-app
// purchase, promo-code redemption and restore runs this call first and
// stops when it fails, so an owner already paying through Stripe cannot
// be sold a second, Apple, subscription. App Store builds that predate
// this call never make it (they are bound through /api/me), so for them
// the RevenueCat webhook's double-billing check is the guard.
import { sql } from '../_lib/db.js';
import { requireUser, ensureWorkspace } from '../_lib/auth.js';
import { requireSameOrigin } from '../_lib/security.js';
import { readBody } from '../_lib/body.js';
import { loadBillingRow, stripePlanRunning } from '../_lib/billingGuard.js';
import { issueIapCustomerKey, legacyIapIdsOff, UPDATE_APP_MESSAGE } from '../_lib/iapIdentity.js';
import { methodNotAllowed, ok, serverError } from '../_lib/json.js';

export const BILLED_ON_WEB_MESSAGE = 'Your Ivy plan is paid on the web, so there is nothing to buy in the app. To change or cancel it, open Ivy in a web browser and go to Account, then Manage subscription.';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const workspaceId = await ensureWorkspace(user.id);
    const body = await readBody(req).catch(() => null);
    const secretId = Number(body?.v) >= 2;

    // 1.0.8 and later (v: 2): the business gets its secret purchase id,
    // made on first use, before anything else. From then on the business
    // is known to use an app that proves its purchases, and a purchase
    // filed under its plain id is no longer applied (the webhook).
    const key = secretId ? await issueIapCustomerKey(workspaceId, user.id) : null;
    if (secretId && !key) return res.status(403).json({ error: 'Only the owner of the business can buy a plan.' });

    const row = await loadBillingRow(workspaceId);
    if (stripePlanRunning(row)) {
      return res.status(409).json({ error: BILLED_ON_WEB_MESSAGE, code: 'billed_on_web', provider: 'stripe' });
    }
    if (secretId) {
      await sql`
        UPDATE workspaces SET revenuecat_user_id = ${workspaceId}
         WHERE id = ${workspaceId} AND owner_id = ${user.id} AND revenuecat_user_id IS NULL
      `;
      return ok(res, { appUserId: key });
    }

    // Up to 1.0.7: the app files its purchase under the plain business id.
    // Once the owner has used a newer app (the business has its secret
    // id), or the old way has been switched off, such a purchase would not
    // be applied, so the sale is stopped here, before any money moves, with
    // words the old app shows on its purchase screen.
    const issued = await sql`SELECT iap_customer_key FROM workspaces WHERE id = ${workspaceId}`;
    if (issued.rows[0]?.iap_customer_key || legacyIapIdsOff()) {
      return res.status(409).json({ error: UPDATE_APP_MESSAGE, code: 'update_app' });
    }
    await sql`
      UPDATE workspaces
         SET revenuecat_user_id = ${workspaceId}
       WHERE id = ${workspaceId} AND owner_id = ${user.id}
    `;
    return ok(res, { appUserId: workspaceId });
  } catch (err) {
    return serverError(res, err, req);
  }
}
