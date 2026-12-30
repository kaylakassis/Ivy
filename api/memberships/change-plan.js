// POST /api/memberships/change-plan
//   body: { clientMembershipId, newMembershipId }
//
// Owner-side endpoint to switch a client's recurring tier.
//
// To a plan that costs the same or less, on the same billing period: done
// here. Stripe subscriptions.update with the new price +
// proration_behavior=create_prorations; the customer.subscription.updated
// webhook then carries the new items[] and applySubscriptionState resyncs
// the local snapshot (membership_id/name/price_cents/interval). This
// endpoint does NOT mutate that snapshot itself.
//
// To a plan that could charge the member's card MORE (a higher price, or a
// different billing period): not done here. The member is emailed a link
// and the change is applied only when they agree
// (api/membership-change/[token].js). It used to be applied at once, so a
// business could raise what a member's saved card is charged without the
// member knowing. Answer: { changed: false, pending: true }.
import { sql } from '../_lib/db.js';
import { requireUser } from '../_lib/auth.js';
import { ensureActiveWorkspace } from '../_lib/workspaceGate.js';
import { readBody } from '../_lib/body.js';
import { requireSameOrigin } from '../_lib/security.js';
import { planChangeNeedsMember, applyPlanChange, requestPlanChange, clearPlanChange } from '../_lib/membershipChange.js';
import { badRequest, methodNotAllowed, notFound, ok, serverError } from '../_lib/json.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const workspaceId = await ensureActiveWorkspace(user, req, res);
    if (!workspaceId) return;
    const body = await readBody(req);
    const cmId = String(body.clientMembershipId || '').trim();
    const newMembershipId = String(body.newMembershipId || '').trim();
    if (!cmId)             return badRequest(res, 'clientMembershipId is required');
    if (!newMembershipId)  return badRequest(res, 'newMembershipId is required');

    // Look up the live membership row scoped to this workspace. The
    // FK + workspace_id guard means an owner can't change a plan for
    // a client in another workspace even if they guess the id.
    const cm = (await sql`
      SELECT id, client_id, stripe_subscription_id, membership_id, status,
             membership_name, price_cents, interval
        FROM client_memberships
       WHERE id = ${cmId} AND workspace_id = ${workspaceId}
       LIMIT 1
    `).rows[0];
    if (!cm) return notFound(res, 'Membership not found');
    if (cm.status === 'cancelled') return badRequest(res, "This client's membership is cancelled");
    if (!cm.stripe_subscription_id) return badRequest(res, 'No Stripe subscription on file for this membership');
    if (cm.membership_id === newMembershipId) {
      return badRequest(res, 'Client is already on that tier');
    }

    // Resolve the new tier (workspace-scoped, must have a Stripe price).
    const tier = (await sql`
      SELECT id, name, stripe_price_id, active, price_cents, interval
        FROM memberships
       WHERE id = ${newMembershipId} AND workspace_id = ${workspaceId}
       LIMIT 1
    `).rows[0];
    if (!tier) return notFound(res, 'New tier not found');
    if (!tier.active) return badRequest(res, "That tier isn't accepting new members");
    if (!tier.stripe_price_id) return badRequest(res, 'New tier has no Stripe price provisioned');

    // A change that could charge the member more is theirs to agree to.
    if (planChangeNeedsMember(cm, tier)) {
      // Ask at the address of the member's own Ivy account when they have
      // one: the address on the client record is the business's to edit.
      const client = (await sql`
        SELECT c.id, c.name, COALESCE(u.email, c.email) AS email
          FROM clients c
          LEFT JOIN users u ON u.id = c.user_id AND u.deleted_at IS NULL
         WHERE c.id = ${cm.client_id} AND c.workspace_id = ${workspaceId}
      `).rows[0];
      const asked = await requestPlanChange({ workspaceId, cm, tier, client });
      if (!asked.sent) {
        return badRequest(res, asked.reason === 'no-email'
          ? 'This plan costs more or bills on a different schedule, so the client has to agree to it, and there is no email address on file to ask them. Add their email and try again.'
          : 'This plan costs more or bills on a different schedule, so the client has to agree to it, and the email asking them could not be sent. Nothing was changed. Try again later.');
      }
      return ok(res, {
        changed: false,
        pending: true,
        targetTier: { id: tier.id, name: tier.name },
        message: `${client.name || client.email} has been emailed to agree to ${tier.name}. Nothing changes until they say yes.`,
      });
    }

    try {
      await applyPlanChange({ workspaceId, subscriptionId: cm.stripe_subscription_id, tier });
    } catch (err) {
      if (err.userMessage) return badRequest(res, err.message);
      return serverError(res, err);
    }
    // An earlier request waiting on the member is overtaken by this change.
    await clearPlanChange({ workspaceId, cmId: cm.id });

    return ok(res, {
      changed: true,
      // Local row will be resynced by the webhook; surface the target
      // so the UI can optimistically show the new tier name.
      targetTier: { id: tier.id, name: tier.name },
    });
  } catch (err) {
    return serverError(res, err);
  }
}
