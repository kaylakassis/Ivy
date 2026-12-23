// 7-day data retention after a paid subscription ends.
//
// Policy (owner-facing copy lives in subscriptionNotify.js):
//   • The day a workspace that has ever paid stops being active (cancelled
//     and the paid period ran out, suspended after dunning, or Apple
//     expiration) we stamp data_deletion_at = now + 7 days and tell the
//     owner by email + push: access has ended, download your data, it is
//     permanently deleted on <date> unless you resubscribe.
//   • ~2 days before the date we send one reminder.
//   • On the date, if the workspace is STILL inactive, every business row
//     tied to the workspace is deleted (clients, bookings, invoices,
//     documents, messages, website, automations, Ivy history, ...) and the
//     workspace row is reset to a blank shell. The owner's login and the
//     billing history (Stripe/Apple ids, converted_at, trial dates) are
//     kept so they can sign in, start again or delete the account, and so
//     a lapsed owner can never claim a second free trial.
//   • Resubscribing (or a comp from Admin) at any point before the date
//     cancels the deletion: the stamps are cleared and nothing happens.
//
// Trials that never paid get a longer clock: 4 weeks after the trial
// ended (never less than 7 days from when the clock is first set, so a
// backlog of old trials still gets a real notice). The win-back offer
// cron keeps running inside that window; the notice email and the 2-day
// reminder both point at picking a plan.
import { sql } from './db.js';
import { isWorkspaceActive, invalidateOwnerWorkspace } from './clientPortal.js';
import { evictWorkspaceGateCache } from './workspaceGate.js';
import { recordAudit } from './audit.js';
import { notifyDataDeletionScheduled, notifyDataDeletionReminder, notifyDataDeleted } from './subscriptionNotify.js';
import { reportError } from './monitoring.js';

export const RETENTION_DAYS = 7;
export const TRIAL_RETENTION_DAYS = 28;
export const MIN_NOTICE_DAYS = 7;
export const REMINDER_DAYS_BEFORE = 2;

// Owners whose data is never on the retention clock: comped accounts and
// the operator. isWorkspaceActive() does not know about user_type (the
// workspaceGate bypass does), so the exemption is spelled out here.
export const EXEMPT_OWNER_TYPES = ['sponsored', 'beta', 'super_admin'];
const EXEMPT_OWNER_SQL = `
  EXISTS (SELECT 1 FROM users ou WHERE ou.id = w.owner_id
            AND ou.user_type IN ('sponsored', 'beta', 'super_admin'))`;

// SQL mirror of isWorkspaceActive() (keep the two in step), plus the owner
// exemption: "inactive AND eligible for the retention clock".
const INACTIVE_SQL = `
  NOT (w.comp_until IS NOT NULL AND w.comp_until > NOW())
  AND NOT (w.subscription_status = 'trialing' AND w.trial_ends_at IS NOT NULL AND w.trial_ends_at > NOW())
  AND NOT (w.subscription_status = 'active' AND w.subscription_period_end IS NOT NULL AND w.subscription_period_end > NOW())
  AND COALESCE(w.subscription_status, 'inactive') <> 'past_due'
  AND NOT ${EXEMPT_OWNER_SQL}`;

// Tables keyed by workspace_id that survive a purge: operator records
// with no business content (billing/reward ledgers, moderation reports,
// audit trail, usage counters, webhook dedup, bug reports to the operator).
export const RETAINED_TABLES = new Set([
  'audit_events', 'abuse_reports', 'ivy_usage', 'referral_reward_ledger',
  'apple_renewal_extensions', 'webhook_event_dedup', 'bug_reports',
]);

// Workspace columns that survive the reset: identity, billing state and
// the retention stamps themselves. Everything else goes back to default.
const KEEP_COLUMN = /^(id|owner_id|created_at|updated_at|subscription_.*|trial_.*|converted_at|stripe_.*|apple_.*|revenuecat_user_id|paywall_first_seen_at|winback_.*|comp_.*|cancel_at_period_end|plan_ending_reminder_sent_at|data_deletion_.*|data_purged_at|waitlist_discount_at)$/;

// 1. A paid workspace that is now inactive and not yet scheduled.
export async function scheduleDeletions() {
  const { rows } = await sql.query(`
    UPDATE workspaces w
       SET data_deletion_at = NOW() + ($1::int || ' days')::interval,
           data_deletion_notice_sent_at = NULL,
           data_deletion_reminder_sent_at = NULL
      FROM users u
     WHERE u.id = w.owner_id AND u.deleted_at IS NULL
       AND w.converted_at IS NOT NULL
       AND w.data_deletion_at IS NULL
       AND w.data_purged_at IS NULL
       AND ${INACTIVE_SQL}
    RETURNING w.id, w.data_deletion_at, w.subscription_period_end, w.subscription_source`,
    [RETENTION_DAYS]);
  // 1b. A trial that ended without ever paying: 4 weeks after the trial end.
  const trials = await sql.query(`
    UPDATE workspaces w
       SET data_deletion_at = GREATEST(w.trial_ends_at + ($1::int || ' days')::interval,
                                       NOW() + ($2::int || ' days')::interval),
           data_deletion_notice_sent_at = NULL,
           data_deletion_reminder_sent_at = NULL
      FROM users u
     WHERE u.id = w.owner_id AND u.deleted_at IS NULL
       AND w.converted_at IS NULL
       AND w.subscription_status = 'trialing'
       AND w.trial_ends_at IS NOT NULL AND w.trial_ends_at < NOW()
       AND w.data_deletion_at IS NULL
       AND w.data_purged_at IS NULL
       AND ${INACTIVE_SQL}
    RETURNING w.id, w.data_deletion_at, w.trial_ends_at`,
    [TRIAL_RETENTION_DAYS, MIN_NOTICE_DAYS]);
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    await sql`UPDATE workspaces SET data_deletion_notice_sent_at = NOW() WHERE id = ${r.id}`;
    // eslint-disable-next-line no-await-in-loop
    await notifyDataDeletionScheduled({ workspaceId: r.id, deleteAt: r.data_deletion_at, endedAt: r.subscription_period_end, source: r.subscription_source });
  }
  for (const r of trials.rows) {
    // eslint-disable-next-line no-await-in-loop
    await sql`UPDATE workspaces SET data_deletion_notice_sent_at = NOW() WHERE id = ${r.id}`;
    // eslint-disable-next-line no-await-in-loop
    await notifyDataDeletionScheduled({ workspaceId: r.id, deleteAt: r.data_deletion_at, endedAt: r.trial_ends_at, trial: true });
  }
  return rows.length + trials.rows.length;
}

// 2. Resubscribed (or comped) before the date: call it off.
export async function clearRescued() {
  const { rows } = await sql.query(`
    UPDATE workspaces w
       SET data_deletion_at = NULL, data_deletion_notice_sent_at = NULL, data_deletion_reminder_sent_at = NULL
     WHERE w.data_deletion_at IS NOT NULL AND NOT (${INACTIVE_SQL})
    RETURNING w.id`);
  return rows.length;
}

// 3. One reminder ~2 days out.
export async function sendReminders() {
  const { rows } = await sql.query(`
    UPDATE workspaces w
       SET data_deletion_reminder_sent_at = NOW()
     WHERE w.data_deletion_at IS NOT NULL
       AND w.data_deletion_reminder_sent_at IS NULL
       AND w.data_deletion_at <= NOW() + ($1::int || ' days')::interval
       AND w.data_deletion_at > NOW()
       AND ${INACTIVE_SQL}
    RETURNING w.id, w.data_deletion_at, (w.converted_at IS NULL) AS trial`, [REMINDER_DAYS_BEFORE]);
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    await notifyDataDeletionReminder({ workspaceId: r.id, deleteAt: r.data_deletion_at, trial: r.trial });
  }
  return rows.length;
}

// Every (table, column) that holds rows belonging to a workspace:
//   - any column named workspace_id (some have no foreign key), and
//   - any column, whatever its name, that references workspaces(id) and
//     is deleted along with it (ON DELETE CASCADE). That is how a shop
//     page belongs to its business (shops.owner_workspace_id): it would
//     go if the workspace row were deleted, so it goes in a purge too.
//     A column that is only cleared when a workspace goes (ON DELETE SET
//     NULL, e.g. a comp invite's claimed_workspace_id) is not business
//     content and is left alone.
// Base tables only: the admin_real_* analytics views also expose a
// workspace_id column and must never be deleted through.
export async function workspaceOwnedColumns() {
  const { rows } = await sql.query(
    `SELECT c.table_name, c.column_name FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'workspace_id' AND c.table_name <> 'workspaces'
        AND t.table_type = 'BASE TABLE'
     UNION
     SELECT cl.relname AS table_name, a.attname AS column_name
       FROM pg_constraint k
       JOIN pg_class cl ON cl.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
      WHERE k.contype = 'f' AND k.confrelid = 'public.workspaces'::regclass AND k.confdeltype = 'c'
        AND array_length(k.conkey, 1) = 1
        AND n.nspname = 'public' AND cl.relkind = 'r' AND cl.relname <> 'workspaces'
      ORDER BY table_name, column_name`);
  return rows.filter((r) => !RETAINED_TABLES.has(r.table_name));
}

// Delete every business row for one workspace and reset the shell.
// Idempotent: safe to re-run if an earlier attempt died halfway.
//
// A table whose delete fails is tried once more after the others (the
// usual cause is another table still pointing at its rows). If anything
// still cannot be deleted this THROWS and the workspace is left as it
// was, still due: it must never be marked "permanently deleted", and its
// owner never told so, while some of its data is still there.
export async function purgeWorkspaceData(workspaceId) {
  const cols = await workspaceOwnedColumns();
  const deleted = {};
  const run = async (list) => {
    const failed = [];
    for (const c of list) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await sql.query(`DELETE FROM "${c.table_name}" WHERE "${c.column_name}" = $1`, [workspaceId]);
        if (r.rowCount) deleted[c.table_name] = (deleted[c.table_name] || 0) + r.rowCount;
      } catch (err) {
        failed.push({ ...c, error: err.message });
      }
    }
    return failed;
  };
  let failed = await run(cols);
  if (failed.length) failed = await run(failed);
  if (failed.length) {
    const err = new Error(`purge incomplete for workspace ${workspaceId}: ${failed.map((f) => `${f.table_name} (${f.error})`).join('; ').slice(0, 600)}`);
    err.failedTables = failed.map((f) => f.table_name);
    throw err;
  }
  const { rows: wcols } = await sql.query(
    `SELECT column_name, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'workspaces'`);
  const resets = wcols
    .filter((c) => !KEEP_COLUMN.test(c.column_name))
    .filter((c) => c.is_nullable === 'YES' || c.column_default != null)
    .map((c) => `"${c.column_name}" = DEFAULT`);
  await sql.query(
    `UPDATE workspaces SET ${resets.join(', ')}, data_purged_at = NOW(), data_deletion_at = NULL WHERE id = $1`,
    [workspaceId]);
  return deleted;
}

// 4. Due and still inactive → purge. Re-reads each workspace row FRESH
//    (not the batch snapshot) immediately before deleting, with the same
//    predicate the paywall uses plus the owner exemption. A payment, a comp
//    or a role change that lands between the batch SELECT and this row's
//    turn cancels the purge.
export async function purgeDue(stats = {}) {
  const { rows } = await sql.query(`
    SELECT w.id, w.owner_id
      FROM workspaces w JOIN users u ON u.id = w.owner_id
     WHERE w.data_deletion_at IS NOT NULL AND w.data_deletion_at <= NOW() AND w.data_purged_at IS NULL
     ORDER BY w.data_deletion_at ASC LIMIT 200`);
  let purged = 0;
  let failed = 0;
  for (const due of rows) {
    // One business whose data cannot be deleted (or whose row cannot be
    // read just now) must not stop the ones after it. It stays due and
    // is tried again on the next run; nothing is recorded or emailed
    // for it.
    try {
      // eslint-disable-next-line no-await-in-loop
      if (await purgeOneDue(due.id)) purged++;
    } catch (err) {
      failed++;
      // eslint-disable-next-line no-console
      console.error('[data-retention] purge failed, will retry:', due.id, err.message);
      try { reportError(err, { extra: { workspaceId: due.id, job: 'data-retention' } }); } catch { /* ignore */ }
    }
  }
  stats.failed = failed;
  return purged;
}

// true when the workspace was purged; false when it turned out not to be
// due any more (paid, comped, exempt, already purged).
async function purgeOneDue(workspaceId) {
  const fresh = await sql`
    SELECT w.id, w.owner_id, w.data_deletion_at, w.data_purged_at, w.subscription_status, w.trial_ends_at,
           w.subscription_period_end, w.comp_until, u.email, u.name, u.user_type AS owner_type
      FROM workspaces w JOIN users u ON u.id = w.owner_id
     WHERE w.id = ${workspaceId}`;
  const w = fresh.rows[0];
  if (!w || w.data_purged_at || !w.data_deletion_at || new Date(w.data_deletion_at).getTime() > Date.now()) return false;
  if (isWorkspaceActive(w) || EXEMPT_OWNER_TYPES.includes(w.owner_type)) {
    await sql`UPDATE workspaces SET data_deletion_at = NULL, data_deletion_notice_sent_at = NULL, data_deletion_reminder_sent_at = NULL WHERE id = ${w.id}`;
    return false;
  }
  // Throws if anything could not be deleted: the workspace is then left
  // exactly as it was (still due), with no audit row and no email.
  const deleted = await purgeWorkspaceData(w.id);
  evictWorkspaceGateCache(w.id);
  invalidateOwnerWorkspace(w.owner_id);
  // The data is gone at this point. A failure to record or to email it
  // is reported, and does not count the purge as failed.
  try {
    await recordAudit(null, {
      actor: null, targetUserId: w.owner_id, action: 'workspace.retention_purge',
      meta: { workspaceId: w.id, scheduledFor: w.data_deletion_at, tables: deleted },
    });
    await notifyDataDeleted({ email: w.email, name: w.name });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[data-retention] purged, but the record or the email failed:', w.id, err.message);
    try { reportError(err, { extra: { workspaceId: w.id, job: 'data-retention' } }); } catch { /* ignore */ }
  }
  return true;
}

export async function runDataRetention() {
  const rescued = await clearRescued();
  const scheduled = await scheduleDeletions();
  const reminded = await sendReminders();
  const stats = {};
  const purged = await purgeDue(stats);
  return { rescued, scheduled, reminded, purged, purgeFailed: stats.failed || 0 };
}
