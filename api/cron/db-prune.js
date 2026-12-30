// Nightly retention sweep. Trims rows that are operationally useless
// past a certain age - keeps hot indexes from getting fat at scale.
//
// What gets pruned, why:
//   webhook_event_dedup    > 90 days  - providers don't retry past
//                                       3 days (Stripe), 24h (Square),
//                                       25h (PayPal). 90 = wide buffer.
//   daily_usage_counters   > 90 days  - historical counts useful for
//                                       admin dashboard charts (~3
//                                       months) but not forever.
//   workflow_runs          > 180 days - keeps recent debugging /
//                                       audit context, prunes the
//                                       long tail. workflow_steps
//                                       cascade.
//   rate_limits            > 7 days   - sliding-window rate-limiter
//                                       only ever reads the LAST
//                                       window's worth of rows.
//   notifications          > 60 days  - the bell feed only renders the
//                                       recent 50; older rows are dead
//                                       weight (grows unbounded otherwise).
//   ivy_failures           > 30 days  - failed-reply log for the readiness page
//   webhook_failures       > 30 days  - rejected/failed webhook deliveries
//                                       (ops-alerts reads the last hour)
//   ivy_usage              > 90 days  - per-workspace/day token counters;
//                                       ~3 months is plenty for admin
//                                       charts + the global cap roll-up.
//
// Each table is independent - a failure on one shouldn't abort the
// others. Per-table try/catch with reportError on failure.
//
// Rows go in batches of BATCH_LIMIT, and each table is emptied batch
// after batch until nothing old is left or the run's time is up. (It
// used to take ONE batch per table per night: a table that gains more
// than 5,000 rows a day, as rate_limits does with ordinary traffic,
// grew without limit.) A table cut short says so with more: true and
// carries on the next night.
import { sql } from '../_lib/db.js';
import { reportError } from '../_lib/monitoring.js';
import { methodNotAllowed, ok, serverError, unauthorized } from '../_lib/json.js';
import { cronAuthorized } from '../_lib/cronAuth.js';
import { trackCron } from '../_lib/cronMetrics.js';
import { unpaidCheckoutClientsWhere, CHECKOUT_CLIENT_LIMITS } from '../_lib/checkoutClients.js';

export const BATCH_LIMIT = 5000;
// The function may run 300s (api/cron/** in vercel.json). Stop starting
// new batches well before that; the batch in flight still finishes.
const BUDGET_MS = 200_000;

async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return methodNotAllowed(res, ['GET', 'POST']);
  }
  // Auth: Vercel Cron (Bearer CRON_SECRET), an admin secret, or a
  // signed-in super-admin. This endpoint runs destructive DELETEs, so it
  // must never be reachable unauthenticated.
  if (!(await cronAuthorized(req))) return unauthorized(res);

  try {
    const t0 = Date.now();
    const results = {};
    const prune = (table, where) => pruneTable(table, where, { deadline: t0 + BUDGET_MS });

    results.webhookDedup = await prune('webhook_event_dedup',
      `processed_at < NOW() - INTERVAL '90 days'`);

    results.usageCounters = await prune('daily_usage_counters',
      `day < CURRENT_DATE - 90`);

    results.workflowRuns = await prune('workflow_runs',
      `triggered_at < NOW() - INTERVAL '180 days'`);

    results.rateLimits = await prune('rate_limits',
      `attempted_at < NOW() - INTERVAL '7 days'`);
    // Unusual-activity watch: hourly counters, then the flags raised from
    // them (a visitor's flag carries a network address, so 30 days).
    results.activityReads = await prune('activity_reads',
      `bucket < NOW() - INTERVAL '14 days'`);
    results.activityFlags = await prune('activity_flags',
      `first_at < NOW() - INTERVAL '30 days'`);
    // Which screens owners open (Admin > First week): six months.
    results.screenVisits = await prune('screen_visits',
      `day < CURRENT_DATE - INTERVAL '180 days'`);
    results.activityTrust = await prune('activity_trust',
      `until < NOW() - INTERVAL '1 day'`);
    // 2-step email codes live 10 minutes; a day covers the hourly send cap.
    results.mfaEmailCodes = await prune('mfa_email_codes',
      `created_at < NOW() - INTERVAL '1 day'`);
    // Failed Ivy replies: the readiness page only reads the last 24h.
    results.ivyFailures = await prune('ivy_failures',
      `created_at < NOW() - INTERVAL '30 days'`);

    // In-app bell feed. The reader (api/me/notification-feed.js) only ever
    // shows the recent 50; anything 60+ days old is unreachable weight and the
    // table otherwise grows without bound.
    results.notifications = await prune('notifications',
      `created_at < NOW() - INTERVAL '60 days'`);

    // Per-workspace/day Ivy token counters. ~3 months covers admin usage
    // charts and the global-spend roll-up; older rows just bloat the table.
    results.ivyUsage = await prune('ivy_usage',
      `day < CURRENT_DATE - 90`);

    results.cronRuns = await prune('cron_runs',
      `COALESCE(finished_at, started_at) < NOW() - INTERVAL '30 days'`);

    // Ivy approval cards: each lives 15 minutes. Keep a week of history
    // (approved, declined or lapsed) for support questions, then drop it;
    // the stored arguments can contain client details.
    results.ivyPendingActions = await prune('ivy_pending_actions',
      `created_at < NOW() - INTERVAL '7 days'`);

    // Webhook deliveries we could not handle; the ops-alerts cron only
    // reads the last hour.
    results.webhookFailures = await prune('webhook_failures',
      `created_at < NOW() - INTERVAL '30 days'`);

    // Idempotency records expire at 24h + grace. Pruning at 48h is
    // safe - no real client retries arrive that late.
    results.idempotencyRecords = await prune('idempotency_records',
      `created_at < NOW() - INTERVAL '48 hours'`);

    // Soft-deleted accounts. account/delete.js stamps users.deleted_at
    // and mangles the email so re-signup with the original address
    // works immediately; the actual row sticks around for 30 days so
    // a mistaken delete can be undone (super-admin clears deleted_at
    // + restores original email from the audit_events meta). After 30d
    // the DELETE here cascades workspaces → everything underneath.
    results.softDeletedUsers = await prune('users',
      `deleted_at IS NOT NULL AND deleted_at < NOW() - INTERVAL '30 days'`);

    // Confirm-first sign-ups that were never finished (the link in the
    // email was not opened within a week). Nobody could ever sign in to
    // them, so there is nothing in them; removing the row frees the
    // address and stops Ivy holding an email its owner may never have
    // typed. (The link itself expires after a day.)
    results.unfinishedSignups = await prune('users',
      `confirm_required = TRUE AND email_verified_at IS NULL AND created_at < NOW() - INTERVAL '7 days'`);

    // Client records a public checkout made for someone who never paid
    // (api/_lib/checkoutClients.js): removed once the checkout can no
    // longer be paid and nothing at all is attached to the record.
    results.unpaidCheckoutClients = await pruneUnpaidCheckoutClients({ deadline: t0 + BUDGET_MS });

    return ok(res, { ok: true, results, durationMs: Date.now() - t0 });
  } catch (err) {
    return serverError(res, err);
  }
}

// Delete rows matching `whereClause`, capped at BATCH_LIMIT. The
// DELETE ... USING (SELECT id FROM t WHERE ... LIMIT N) pattern
// would be more selective but requires every table to have an `id`
// PK - webhook_event_dedup uses a composite PK. Plain LIMIT in the
// DELETE itself is non-standard in Postgres; the safe portable
// pattern is to delete by primary key matches selected via CTE.
//
// Repeats until a batch comes back short (nothing old is left) or the
// deadline passes. Every table gets at least one batch, however late in
// the run its turn comes, so a slow table earlier in the list can never
// shut the later ones out altogether.
export async function pruneTable(tableName, whereClause, { deadline = Infinity, batchLimit = BATCH_LIMIT, maxBatches = 2000 } = {}) {
  let deleted = 0;
  let batches = 0;
  try {
    // CTE picks the doomed rows by ctid (works for composite PKs),
    // DELETE joins on it.
    const text = `
      WITH doomed AS (
        SELECT ctid FROM ${tableName}
         WHERE ${whereClause}
         LIMIT ${batchLimit}
      )
      DELETE FROM ${tableName} WHERE ctid IN (SELECT ctid FROM doomed)
    `;
    for (;;) {
      const r = await sql.query(text);
      const n = r.rowCount ?? 0;
      deleted += n;
      batches += 1;
      if (n < batchLimit) return { deleted, table: tableName, batches };
      if (Date.now() >= deadline || batches >= maxBatches) return { deleted, table: tableName, batches, more: true };
    }
  } catch (err) {
    console.error(`[db-prune] ${tableName}: ${err.message}`);
    try { reportError(err, { extra: { table: tableName, whereClause } }); }
    catch { /* ignore */ }
    return { error: err.message, table: tableName, deleted, batches };
  }
}

// Unpaid checkout records. Two steps: delete the ones nothing points at,
// then take the stamp off whatever is left past the same age (something
// is attached to those, or someone edited them: they are ordinary clients
// now and are never looked at again). The second step is skipped when the
// first did not finish, so a record is never unstamped before it was
// checked.
export async function pruneUnpaidCheckoutClients({ deadline = Infinity, days = CHECKOUT_CLIENT_LIMITS.keepDays } = {}) {
  let where;
  try {
    where = await unpaidCheckoutClientsWhere(days);
  } catch (err) {
    console.error(`[db-prune] clients (unpaid checkouts): ${err.message}`);
    return { error: err.message, table: 'clients', deleted: 0 };
  }
  const out = await pruneTable('clients', where, { deadline });
  if (out.error || out.more) return out;
  try {
    const kept = await sql.query(
      `UPDATE clients SET checkout_pending_at = NULL
        WHERE checkout_pending_at < NOW() - INTERVAL '${Math.max(2, Math.floor(Number(days) || 0))} days'`,
    );
    return { ...out, kept: kept.rowCount ?? 0 };
  } catch (err) {
    console.error(`[db-prune] clients (unpaid checkouts, keep): ${err.message}`);
    return { ...out, error: err.message };
  }
}

export default trackCron('db-prune', handler);
