// Daily Stripe reconcile sweep.
//
// What this does:
//   • For every workspace with Stripe Connect enabled, list active +
//     past_due + trialing + recently-cancelled subscriptions and
//     replay each through applySubscriptionState. This catches drift
//     that the webhook missed - dropped deliveries, retries past
//     Stripe's retention window, subscriptions created/edited in the
//     Stripe Dashboard during a webhook outage, plan changes that
//     fired before the metadata stamping was added, etc.
//
//   • Idempotent. applySubscriptionState is guarded - same state
//     replay is a no-op UPDATE; tier changes still resync.
//
//   • Membership payments as revenue (api/_lib/membershipRevenue.js).
//     Each subscription comes back with its latest invoice, so a paid
//     one that was never recorded (the payment event was missed, or is
//     not switched on for the webhook) is recorded here at no extra
//     Stripe call. A membership whose payment history has never been
//     read gets it read once, which is how payments from before that
//     existed reach the revenue figures.
//
// Why a cron, not just the webhook:
//   The webhook is the fast path; this cron is the ground-truth
//   reconciler. If the webhook ever has a bad day (Vercel outage,
//   missed signing secret rotation, network blip), this still gets
//   the local state correct by morning.
//
// Scale notes:
//   • Previous version capped at 500 workspaces/run. At 1M workspaces
//     that drops 99.95% of accounts from the daily reconcile. Now uses
//     keyset-paginated workspace iteration inside the deadline loop +
//     optional shard fan-out via ?shard=K&shards=N — same pattern as
//     the other crons.
//   • Stripe's account-level rate limit is 100 req/sec. Each workspace
//     fires ≥1 listStripeSubscriptions call; a heavy run can saturate.
//     Each Stripe call now runs through retryStripeOn429 which sleeps
//     per the Retry-After header (or exponential fallback) for up to
//     3 attempts before giving up on that workspace.
import { sql } from '../_lib/db.js';
import { loadStripeCreds } from '../_lib/stripeCreds.js';
import { listStripeSubscriptions } from '../_lib/stripe.js';
import { applySubscriptionState } from '../_lib/memberships.js';
import { recordLatestMembershipInvoice, backfillMembershipHistory } from '../_lib/membershipRevenue.js';
import { cronAuthorized } from '../_lib/cronAuth.js';
import { syncStripeAccountStatuses } from '../_lib/riskHold.js';
import { trackCron } from '../_lib/cronMetrics.js';
import { ok, serverError, unauthorized } from '../_lib/json.js';
import { shardFromReq, shardClause, withDeadline, terminationReason } from '../_lib/cronShard.js';
import { ensureSchemaApplied } from '../_lib/ensureSchema.js';

// Per-batch workspace fetch. Each workspace fires N Stripe API calls
// (1 per page of subs) so smaller batches mean tighter deadline checks
// + smaller blast radius if Stripe rate-limits us.
const WS_BATCH_SIZE = 100;
const MAX_SUBS_PER_WORKSPACE = 1000; // safety on pagination
const MAX_RETRIES_429 = 3;

// Sleep + exponential backoff for Stripe 429s. stripeFetch throws an
// Error with err.status = 429 on rate-limit responses; we treat anything
// else as a real error and bubble. Without a Retry-After header (which
// our fetch wrapper doesn't currently expose) we back off with
// 1s → 2s → 4s, well under the cron's 4min deadline.
async function retryStripeOn429(fn) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (err?.status !== 429 || attempt >= MAX_RETRIES_429) throw err;
      const waitMs = 1000 * 2 ** attempt;
      attempt += 1;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

async function handler(req, res) {
  if (!(await cronAuthorized(req))) return unauthorized(res);

  try {
    await ensureSchemaApplied();
    const { shard, shards } = shardFromReq(req);
    const shardFilter = shardClause({ shard, shards }, 'workspace_id');

    // Fraud protection: ask Stripe whether it has rejected or restricted
    // any connected account, in case that webhook never arrived. A
    // rejection takes the business offline (api/_lib/riskHold.js). Runs
    // on the first shard only, bounded, and never fails the reconcile.
    let accountStatus = null;
    if (!shard) {
      try { accountStatus = await syncStripeAccountStatuses({ limit: 500, deadlineMs: 25000 }); }
      catch (e) { accountStatus = { ok: false, reason: String(e?.message || e).slice(0, 120) }; }
    }

    let workspaces = 0, scanned = 0, applied = 0, created = 0,
        retiered = 0, skipped = 0, errors = 0, rateLimited = 0, batches = 0,
        paymentsRecorded = 0, paymentErrors = 0;
    let emptied = false;
    // LEAST RECENTLY CHECKED FIRST (finance_settings.stripe_reconciled_at,
    // stamped after every business whether or not Stripe answered). A run
    // that runs out of time leaves the unchecked ones with the oldest
    // stamps, so the next run starts with them. It used to walk workspace
    // ids from the lowest on every run, so once there were more businesses
    // than one run could cover, the rest were never checked.
    // Rows stamped during this run are not picked again by it.
    const runStart = new Date();
    // If a stamp could not be written the row comes straight back: stop
    // rather than check the same business over and over.
    const seenWs = new Set();
    const stamp = (workspaceId) => sql`UPDATE finance_settings SET stripe_reconciled_at = NOW() WHERE workspace_id = ${workspaceId}`.catch(() => {});

    await withDeadline(async (deadline) => {
      while (Date.now() < deadline) {
        const ws = await sql.query(
          `SELECT workspace_id FROM finance_settings
            WHERE (stripe_connect_user_id IS NOT NULL
               OR stripe_secret_encrypted IS NOT NULL)
              AND (stripe_reconciled_at IS NULL OR stripe_reconciled_at < $1)
              ${shardFilter}
            ORDER BY stripe_reconciled_at ASC NULLS FIRST, workspace_id ASC
            LIMIT ${WS_BATCH_SIZE}`,
          [runStart],
        );
        if (ws.rows.length === 0) { emptied = true; break; }
        if (ws.rows.every((r) => seenWs.has(r.workspace_id))) break;
        batches += 1;

        for (const row of ws.rows) {
          if (Date.now() >= deadline) break;
          if (seenWs.has(row.workspace_id)) continue;
          seenWs.add(row.workspace_id);
          workspaces += 1;
          const workspaceId = row.workspace_id;
          let creds;
          try {
            creds = await loadStripeCreds(workspaceId);
          } catch {
            skipped++;
            await stamp(workspaceId);
            continue;
          }

          // Page through every subscription on the account. Stripe
          // caps limit=100; the starting_after cursor walks the rest.
          let startingAfter = null;
          let seen = 0;
          let workspaceBailed = false;
          while (!workspaceBailed) {
            let page;
            try {
              page = await retryStripeOn429(() => listStripeSubscriptions({
                secretKey: creds.secretKey,
                stripeAccount: creds.stripeAccount,
                startingAfter,
                limit: 100,
                expand: ['data.latest_invoice'],
              }));
            } catch (err) {
              // 429 after MAX_RETRIES_429 means we're truly saturated —
              // bail this workspace, surface the count, let the next
              // tick retry.
              if (err?.status === 429) rateLimited++;
              else {
                console.warn('[stripe-reconcile] list failed for', workspaceId, err.message);
                errors++;
              }
              workspaceBailed = true;
              break;
            }
            const subs = page?.data || [];
            if (subs.length === 0) break;

            for (const sub of subs) {
              scanned++;
              seen++;
              try {
                const result = await applySubscriptionState({
                  workspaceId, sub,
                  stripeContext: { secretKey: creds.secretKey, stripeAccount: creds.stripeAccount },
                });
                if (result === 'created') created++;
                else if (result === 'retiered') retiered++;
                else if (result === 'ok') applied++;
                else skipped++;
                // Its payments, as revenue. Counted apart from the state
                // sync: a payment that could not be read today is read
                // tomorrow and must not mark the subscription as failed.
                if ((result === 'ok' || result === 'created' || result === 'retiered') && Date.now() < deadline) {
                  try {
                    const stripeCreds = { secretKey: creds.secretKey, stripeAccount: creds.stripeAccount };
                    const latest = await retryStripeOn429(() => recordLatestMembershipInvoice({ workspaceId, sub, creds: stripeCreds }));
                    if (latest === 'recorded') paymentsRecorded++;
                    paymentsRecorded += await retryStripeOn429(() => backfillMembershipHistory({
                      workspaceId, subscriptionId: sub.id, creds: stripeCreds, deadline,
                    }));
                  } catch (err) {
                    console.warn('[stripe-reconcile] membership payments not read for', sub?.id, err.message);
                    paymentErrors++;
                  }
                }
              } catch (err) {
                console.warn('[stripe-reconcile] apply failed for', sub?.id, err.message);
                errors++;
              }
            }

            if (!page.has_more || seen >= MAX_SUBS_PER_WORKSPACE) break;
            startingAfter = subs[subs.length - 1]?.id;
            if (!startingAfter) break;
          }
          // Stamped whether or not Stripe answered: a business whose key
          // no longer works must not hold everyone else back.
          await stamp(workspaceId);
        }
      }
    });

    const terminatedBy = terminationReason({ emptied, hitCap: false });
    return ok(res, {
      shard, shards, batches,
      workspaces, scanned, applied, created, retiered, skipped, errors, rateLimited,
      paymentsRecorded, paymentErrors,
      accountStatus,
      terminatedBy,
    });
  } catch (err) {
    return serverError(res, err);
  }
}

export default trackCron('stripe-reconcile', handler);
