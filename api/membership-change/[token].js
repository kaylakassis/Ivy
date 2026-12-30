// /api/membership-change/:token (public, no auth)
//   GET  → the plan change a business asked a member to agree to
//   POST → { action: 'accept' } applies it on the member's subscription
//          { action: 'decline' } drops it; nothing changes
//
// The token is the link emailed to the member when a business asks to move
// them to a plan that could charge their card more (api/_lib/
// membershipChange.js). Only its sha256 is stored. The link is used up by
// either answer, replaced by a newer request, and stops working after
// PLAN_CHANGE_DAYS.
import { sql } from '../_lib/db.js';
import { readBody } from '../_lib/body.js';
import { enforce, getClientIp } from '../_lib/rate-limit.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';
import { notifyOwnerSafe } from '../_lib/push.js';
import { applyPlanChange, hashPlanChangeToken, planPriceLabel, PLAN_CHANGE_DAYS } from '../_lib/membershipChange.js';
import { badRequest, methodNotAllowed, notFound, ok, serverError } from '../_lib/json.js';

const GONE = 'This link is no longer active. Ask the business to send the change again.';

async function resolve(token) {
  if (typeof token !== 'string' || token.length < 16) return null;
  const { rows } = await sql`
    SELECT cm.id, cm.workspace_id, cm.client_id, cm.status, cm.stripe_subscription_id,
           cm.membership_name, cm.price_cents, cm.interval, cm.pending_change_at,
           t.id AS tier_id, t.name AS tier_name, t.price_cents AS tier_price_cents, t.interval AS tier_interval,
           t.active AS tier_active, t.stripe_price_id AS tier_stripe_price_id,
           c.name AS client_name, c.email AS client_email,
           cs.biz_name, cs.brand_logo_url, cs.brand_accent_color, w.name AS workspace_name
      FROM client_memberships cm
      JOIN memberships t ON t.id = cm.pending_membership_id AND t.workspace_id = cm.workspace_id
      JOIN clients c ON c.id = cm.client_id AND c.workspace_id = cm.workspace_id
      JOIN workspaces w ON w.id = cm.workspace_id
      LEFT JOIN calendar_settings cs ON cs.workspace_id = cm.workspace_id
     WHERE cm.pending_change_token_hash = ${hashPlanChangeToken(token)}
       AND cm.pending_change_at > NOW() - make_interval(days => ${PLAN_CHANGE_DAYS})
     LIMIT 1
  `;
  return rows[0] || null;
}

export default async function handler(req, res) {
  try { await ensureSchemaApplied(); } catch { /* tolerate */ }
  const ip = getClientIp(req);
  const blocked = await enforce(req, res, [
    { key: `plan-change:ip:${ip}`, max: 30, windowSeconds: 60 * 60 },
  ]);
  if (blocked) return;
  try {
    const token = (req.query.token || '').toString();
    const row = await resolve(token);
    if (!row) return notFound(res, GONE);
    const business = row.biz_name || row.workspace_name || 'The business';

    if (req.method === 'GET') {
      return ok(res, {
        change: {
          business: { name: business, logoUrl: row.brand_logo_url || null, accentColor: row.brand_accent_color || null },
          clientName: row.client_name || null,
          current: { name: row.membership_name, priceCents: Number(row.price_cents || 0), interval: row.interval },
          next: { name: row.tier_name, priceCents: Number(row.tier_price_cents || 0), interval: row.tier_interval },
          sameInterval: row.interval === row.tier_interval,
        },
      });
    }
    if (req.method !== 'POST') return methodNotAllowed(res, ['GET', 'POST']);

    const body = await readBody(req);
    const action = (body.action || '').toString();
    if (action !== 'accept' && action !== 'decline') {
      return badRequest(res, "action must be 'accept' or 'decline'");
    }
    const who = row.client_name || row.client_email || 'A member';

    if (action === 'accept') {
      if (row.status === 'cancelled' || !row.stripe_subscription_id) return badRequest(res, 'This membership has ended, so there is nothing to change.');
      if (!row.tier_active || !row.tier_stripe_price_id) return badRequest(res, 'That plan is no longer offered. Ask the business about the plans they have now.');
    }

    // Use the link up BEFORE touching the subscription, so two taps (or a
    // tap and a retry) cannot both apply it. Only the request that clears
    // the token goes on.
    const claim = await sql`
      UPDATE client_memberships SET pending_change_token_hash = NULL, updated_at = NOW()
       WHERE id = ${row.id} AND pending_change_token_hash = ${hashPlanChangeToken(token)}
       RETURNING id
    `;
    if (claim.rowCount === 0) return notFound(res, GONE);

    if (action === 'decline') {
      await sql`UPDATE client_memberships SET pending_membership_id = NULL, pending_change_at = NULL WHERE id = ${row.id}`;
      notifyOwnerSafe({
        workspaceId: row.workspace_id, type: 'payments',
        payload: { title: 'Plan change declined', body: `${who} chose to stay on ${row.membership_name}.`,
          url: '/finance', tag: `plan-change-${row.id}` },
      });
      return ok(res, { ok: true, declined: true });
    }

    try {
      await applyPlanChange({
        workspaceId: row.workspace_id, subscriptionId: row.stripe_subscription_id,
        tier: { id: row.tier_id, stripe_price_id: row.tier_stripe_price_id },
      });
    } catch (err) {
      // Nothing was changed: give the link back so the member can try again.
      await sql`UPDATE client_memberships SET pending_change_token_hash = ${hashPlanChangeToken(token)} WHERE id = ${row.id} AND pending_change_token_hash IS NULL AND pending_membership_id = ${row.tier_id}`
        .catch(() => {});
      console.error('[membership-change] could not apply:', err.message);
      return res.status(502).json({ error: 'We could not change your plan just now. Nothing was charged. Please try again in a moment.' });
    }
    // The subscription webhook brings the membership's name and price up
    // to date; this only closes the request.
    await sql`UPDATE client_memberships SET pending_membership_id = NULL, pending_change_at = NULL WHERE id = ${row.id}`;
    notifyOwnerSafe({
      workspaceId: row.workspace_id, type: 'payments',
      payload: { title: 'Plan change agreed', body: `${who} agreed to move to ${row.tier_name} (${planPriceLabel(row.tier_price_cents, row.tier_interval)}).`,
        url: '/finance', tag: `plan-change-${row.id}` },
    });
    return ok(res, { ok: true, accepted: true, plan: row.tier_name });
  } catch (err) {
    return serverError(res, err);
  }
}
