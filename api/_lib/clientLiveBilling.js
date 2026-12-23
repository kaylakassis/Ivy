// Which of these clients are still being charged by a subscription?
//
// Deleting a client removes their membership and program enrolment rows
// by cascade. If one of those is a live subscription at the payment
// provider, the provider keeps charging the person while Ivy no longer
// has any record of why, and nobody can cancel it from the app. So a
// client with live billing must have it cancelled before they are deleted.
//
// Both the single delete (api/clients/[id].js) and the bulk delete
// (api/clients/bulk.js) ask here, so the two cannot drift apart again:
// the bulk delete used to skip this check entirely, and the single one
// only looked at card-billed memberships (not PayPal ones, not programs).
//
// Returns [{ clientId, kind: 'membership' | 'program' }], one row per
// client (membership first when a client has both).
import { sql } from './db.js';

export async function clientsStillBilling(workspaceId, clientIds) {
  const ids = [...new Set((clientIds || []).filter(Boolean).map(String))];
  if (!workspaceId || ids.length === 0) return [];
  const { rows } = await sql.query(
    `SELECT client_id, MIN(kind) AS kind FROM (
       SELECT client_id, 'membership' AS kind
         FROM client_memberships
        WHERE workspace_id = $1 AND client_id = ANY($2::uuid[])
          AND status IN ('active', 'past_due')
          AND (stripe_subscription_id IS NOT NULL OR paypal_subscription_id IS NOT NULL)
       UNION ALL
       SELECT client_id, 'program' AS kind
         FROM program_enrollments
        WHERE workspace_id = $1 AND client_id = ANY($2::uuid[])
          AND status IN ('active', 'past_due')
          AND stripe_subscription_id IS NOT NULL
     ) live GROUP BY client_id`,
    [workspaceId, ids],
  );
  return rows.map((r) => ({ clientId: r.client_id, kind: r.kind }));
}

// What the owner is told. One sentence, says what to do next.
export function stillBillingMessage(blocked, total = 1) {
  if (total <= 1) {
    return blocked[0]?.kind === 'program'
      ? "This client has a program subscription that's still billing. Cancel their subscription first, then delete."
      : "This client has an active membership that's still billing. Cancel their membership first (client profile → Memberships), then delete.";
  }
  const n = blocked.length;
  return `${n} of these clients ${n === 1 ? 'has' : 'have'} a membership or program subscription that's still billing, so nothing was deleted. Cancel ${n === 1 ? 'it' : 'those'} first, then delete.`;
}
