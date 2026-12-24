// POST /api/finance/stripe-disconnect
// Clears all Stripe credentials for this workspace. Pending checkout sessions
// already in flight will still settle on Stripe's side, but the workspace
// won't accept new payments until reconnected.
//
// Clients who are still being billed through the account:
//
// A membership or a program subscription is a subscription that lives on
// the connected account. Disconnecting does not stop it: the client keeps
// being charged, while Ivy can no longer see the renewals or cancel it for
// anyone. So this endpoint will not disconnect while any are live.
//
//   POST {}                        → 409 { code: 'live_billing', live: {...} }
//                                    when something is still billing. Nothing
//                                    is changed.
//   POST { endLiveBilling: true }  → cancels each of those subscriptions at
//                                    the payment provider first (no further
//                                    charges), marks them cancelled here, ends
//                                    automatic invoice payments, and only then
//                                    disconnects. If any cancel fails, the
//                                    account stays connected so it can be
//                                    tried again.
//
// Every client whose billing is ended this way is emailed: the member or
// program subscriber that their subscription ended today and their card
// will not be charged for it again, and the automatic invoice payer that
// automatic payments are off. A client whose subscription was cancelled
// is told even when another one failed and the disconnect did not finish,
// because theirs really has ended.
import { sql } from '../_lib/db.js';
import { requireUser } from '../_lib/auth.js';
import { ensureActiveWorkspace } from '../_lib/workspaceGate.js';
import { requireSameOrigin } from '../_lib/security.js';
import { loadStripeCreds } from '../_lib/stripeCreds.js';
import { cancelSubscription } from '../_lib/stripe.js';
import { endForDisconnectedAccount } from '../_lib/autopay.js';
import { notifyClientSubscriptionEnded } from '../_lib/clientSubscriptionNotify.js';
import { recordWorkspaceAudit } from '../_lib/audit.js';
import { methodNotAllowed, ok, serverError } from '../_lib/json.js';

// Everything on this workspace that the connected account is still billing.
export async function liveStripeBilling(workspaceId) {
  const [memberships, programs, autopay] = await Promise.all([
    sql`SELECT cm.id, cm.stripe_subscription_id, cm.client_id,
                COALESCE(NULLIF(cm.membership_name, ''), m.name) AS label
           FROM client_memberships cm
           LEFT JOIN memberships m ON m.id = cm.membership_id
          WHERE cm.workspace_id = ${workspaceId} AND cm.status IN ('active', 'past_due')
            AND cm.stripe_subscription_id IS NOT NULL`,
    sql`SELECT e.id, e.stripe_subscription_id, e.client_id, p.title AS label
           FROM program_enrollments e
           LEFT JOIN programs p ON p.id = e.program_id
          WHERE e.workspace_id = ${workspaceId} AND e.status IN ('active', 'past_due')
            AND e.stripe_subscription_id IS NOT NULL`,
    sql`SELECT COUNT(*)::int AS n FROM autopay_agreements
         WHERE workspace_id = ${workspaceId} AND status = 'active'`,
  ]);
  return { memberships: memberships.rows, programs: programs.rows, autopay: autopay.rows[0].n };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
export function liveBillingSummary({ memberships, programs, autopay }) {
  const parts = [];
  if (memberships) parts.push(plural(memberships, 'membership', 'memberships'));
  if (programs) parts.push(plural(programs, 'program subscription', 'program subscriptions'));
  if (autopay) parts.push(plural(autopay, 'automatic invoice payment', 'automatic invoice payments'));
  if (parts.length <= 1) return parts[0] || '';
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  if (!requireSameOrigin(req, res)) return;
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const workspaceId = await ensureActiveWorkspace(user, req, res);
    if (!workspaceId) return;
    // A plain disconnect is sent with no body at all, so never wait on the
    // request stream for one: use what the platform already parsed.
    let body = {};
    if (req.body && typeof req.body === 'object') body = req.body;
    else if (typeof req.body === 'string' && req.body) { try { body = JSON.parse(req.body) || {}; } catch { body = {}; } }

    let toTell = null;
    const live = await liveStripeBilling(workspaceId);
    const counts = { memberships: live.memberships.length, programs: live.programs.length, autopay: live.autopay };
    const anyLive = counts.memberships + counts.programs + counts.autopay > 0;

    if (anyLive && body?.endLiveBilling !== true) {
      return res.status(409).json({
        error: `Your clients are still being billed through this account: ${liveBillingSummary(counts)}. Disconnecting would leave those charges running with no way to manage them here, so nothing was changed.`,
        code: 'live_billing',
        live: counts,
      });
    }

    if (anyLive) {
      let failed = 0;
      // Clients whose subscription this request really ended, to be told.
      const ended = [];
      if (live.memberships.length || live.programs.length) {
        const creds = await loadStripeCreds(workspaceId);
        // Cancelled right away, not at the end of the period: once the
        // account is disconnected nothing here can follow a subscription
        // to its end date.
        const cancelAtProvider = async (subscriptionId) => {
          try {
            await cancelSubscription({ secretKey: creds.secretKey, stripeAccount: creds.stripeAccount, subscriptionId, atPeriodEnd: false });
            return true;
          } catch (err) {
            if (err.status === 404) return true;   // already gone there
            console.error('[stripe-disconnect] could not cancel', subscriptionId, err.message);
            return false;
          }
        };
        for (const m of live.memberships) {
          // eslint-disable-next-line no-await-in-loop
          if (!(await cancelAtProvider(m.stripe_subscription_id))) { failed++; continue; }
          // eslint-disable-next-line no-await-in-loop
          const done = await sql`UPDATE client_memberships SET status = 'cancelled', cancelled_at = NOW(), cancel_at_period_end = FALSE, updated_at = NOW()
                     WHERE id = ${m.id} AND workspace_id = ${workspaceId} AND status IN ('active', 'past_due') RETURNING id`;
          if (done.rows.length) ended.push({ kind: 'membership', clientId: m.client_id, label: m.label });
        }
        for (const e of live.programs) {
          // eslint-disable-next-line no-await-in-loop
          if (!(await cancelAtProvider(e.stripe_subscription_id))) { failed++; continue; }
          // eslint-disable-next-line no-await-in-loop
          const done = await sql`UPDATE program_enrollments SET status = 'cancelled', cancelled_at = NOW(), cancel_at_period_end = FALSE, updated_at = NOW()
                     WHERE id = ${e.id} AND workspace_id = ${workspaceId} AND status IN ('active', 'past_due') RETURNING id`;
          if (done.rows.length) ended.push({ kind: 'program', clientId: e.client_id, label: e.label });
        }
      }
      // One at a time: the email provider limits how fast a business can
      // send, and each of these has to arrive.
      const tellEnded = async () => {
        for (const x of ended) {
          // eslint-disable-next-line no-await-in-loop
          await notifyClientSubscriptionEnded({ workspaceId, clientId: x.clientId, kind: x.kind, label: x.label });
        }
      };
      if (failed > 0) {
        await tellEnded();
        return res.status(502).json({
          error: `${plural(failed, 'subscription', 'subscriptions')} could not be cancelled just now, so your account is still connected. Please try again in a moment.`,
          code: 'live_billing_cancel_failed',
          failed,
        });
      }
      await endForDisconnectedAccount(workspaceId);
      recordWorkspaceAudit(req, {
        workspaceId, actor: user, action: 'finance.stripe.disconnect',
        target: { kind: 'finance-settings', id: workspaceId },
        meta: { endedLiveBilling: counts },
      });
      toTell = tellEnded;
    }

    // Clear both Standard-OAuth (legacy) and Account-Links columns. The
    // acct row on Stripe's side stays put - Stripe doesn't let platforms
    // delete connected Express accounts via API. Reconnecting later
    // will create a fresh acct since this row no longer references it.
    await sql`
      UPDATE finance_settings SET
        stripe_publishable_key          = NULL,
        stripe_secret_encrypted         = NULL,
        stripe_webhook_secret_encrypted = NULL,
        stripe_account_label            = NULL,
        stripe_connected_at             = NULL,
        stripe_connect_user_id          = NULL,
        stripe_connect_livemode         = NULL,
        stripe_onboarding_status        = NULL,
        stripe_identity_state           = NULL,
        stripe_verified_at              = NULL,
        stripe_disabled_reason          = NULL
      WHERE workspace_id = ${workspaceId}
    `;
    // After the account is disconnected, so a slow email can never leave
    // the disconnect half done.
    if (toTell) await toTell();
    return ok(res, { connected: false, ...(anyLive ? { ended: counts } : {}) });
  } catch (err) {
    return serverError(res, err);
  }
}
