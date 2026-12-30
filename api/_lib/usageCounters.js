// Per-workspace daily quota counters for email, SMS, and any other
// rate-limitable resource. A compromised or abusive workspace can
// burn shared Resend / Twilio reputation, hitting deliverability
// for every other workspace; this caps that blast radius.
//
// Storage: daily_usage_counters table (see schema.js). One row per
// (workspace_id, counter_key, day). The INSERT ... ON CONFLICT DO
// UPDATE pattern increments atomically - no race when two parallel
// requests from the same workspace hit at once.
//
// Caps are hard ceilings, not soft warnings. A workspace that hits
// 1000 emails/day stops sending until the next UTC day. An admin
// can adjust by writing a higher count manually (rare) or by
// raising the cap globally.
import { sql } from './db.js';

// Defaults. Override per-call when a specific endpoint needs a
// different limit (e.g. password-reset emails are critical and
// shouldn't be counted against the marketing-email quota).
export const DEFAULT_EMAIL_CAP_PER_DAY = 1000;
export const DEFAULT_SMS_CAP_PER_DAY   = 200;

// A business that has not paid and has no card on file (still in its free
// setup period, or on an old no-card trial) gets much lower caps. Anyone
// can open such an account for free, add "clients" with any email or phone
// number, tick consent on their behalf and send them the business's own
// wording, so the full caps made a free account a way to email and text
// strangers from Ivy's address and number. A real new business can still
// invite and message its first clients; the full caps apply as soon as it
// starts a plan. Tune here, or without a deploy through the environment
// (UNPAID_EMAIL_CAP_PER_DAY, UNPAID_SMS_CAP_PER_DAY).
const envCap = (name, fallback) => {
  const n = Number.parseInt(process.env[name] || '', 10);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};
export const UNPAID_EMAIL_CAP_PER_DAY = 100;
export const UNPAID_SMS_CAP_PER_DAY   = 20;

// "New message from <client>" emails to the owner are caused by the
// client, not by the business, so they are counted on their own
// ('email-inbound') and can never use up the allowance the business's
// booking and invoice emails depend on.
export const INBOUND_NOTICE_EMAIL_CAP_PER_DAY = 200;

// Has this business paid, or put a card down? True for:
//   • a business that has paid at least once (converted_at), or is on a
//     paid plan now (active, or past_due while the card is retried)
//   • a trial started through checkout or the App Store (card on file)
//   • complimentary access granted by an admin, and sponsored / beta owners
// A failed read answers true: a database blip must not shrink a paying
// business's allowance (the counters below make the same choice).
export async function hasPaidOrCardOnFile(workspaceId) {
  if (!workspaceId) return true;
  try {
    const { rows } = await sql`
      SELECT (
               w.converted_at IS NOT NULL
               OR w.subscription_status IN ('active', 'past_due')
               OR (w.subscription_status = 'trialing'
                   AND (w.stripe_subscription_id IS NOT NULL OR w.subscription_source = 'apple'))
               OR (w.comp_until IS NOT NULL AND w.comp_until > NOW())
               OR u.user_type IN ('sponsored', 'beta')
             ) AS paid
        FROM workspaces w
        JOIN users u ON u.id = w.owner_id
       WHERE w.id = ${workspaceId}
       LIMIT 1
    `;
    return rows.length === 0 ? true : !!rows[0].paid;
  } catch (err) {
    console.error('[usageCounters] plan lookup failed (using the standard caps):', err.message);
    return true;
  }
}

// Today's caps for this business: { email, sms, paid }.
export async function dailyCapsFor(workspaceId) {
  const paid = await hasPaidOrCardOnFile(workspaceId);
  return paid
    ? { email: DEFAULT_EMAIL_CAP_PER_DAY, sms: DEFAULT_SMS_CAP_PER_DAY, paid }
    : {
      email: envCap('UNPAID_EMAIL_CAP_PER_DAY', UNPAID_EMAIL_CAP_PER_DAY),
      sms: envCap('UNPAID_SMS_CAP_PER_DAY', UNPAID_SMS_CAP_PER_DAY),
      paid,
    };
}

// tryConsumeQuota - atomically increments the counter and returns
//   { ok: true,  count, cap }  → quota available, proceed
//   { ok: false, count, cap }  → cap reached, do NOT send
//
// workspaceId can be null/undefined for system-wide sends (e.g.
// the platform notifying us about a failed payment) - those skip
// the cap entirely. counterKey is short stable identifier
// ('email', 'sms', maybe 'email-marketing' later).
//
// Atomic on Postgres: the INSERT runs first and either inserts a
// fresh row at count=1 or conflicts and increments via the UPDATE
// path. The RETURNING count is the post-increment value, so the
// caller compares against `cap` to decide whether THIS send is
// over the line.
export async function tryConsumeQuota(workspaceId, counterKey, cap) {
  if (!workspaceId) return { ok: true, count: 0, cap };
  const today = new Date().toISOString().slice(0, 10);
  try {
    const { rows } = await sql`
      INSERT INTO daily_usage_counters (workspace_id, counter_key, day, count)
      VALUES (${workspaceId}, ${counterKey}, ${today}::date, 1)
      ON CONFLICT (workspace_id, counter_key, day)
      DO UPDATE SET count = daily_usage_counters.count + 1
      RETURNING count
    `;
    const count = rows[0]?.count ?? 1;
    return { ok: count <= cap, count, cap };
  } catch (err) {
    // Counter-table failure should never block real sends - log + allow.
    // (Worst case under partial-schema: cap is silently disabled until
    // the migrator catches up. Better than dropping every email.)
    console.error(`[usageCounters] ${counterKey} increment failed:`, err.message);
    return { ok: true, count: 0, cap };
  }
}

// Optional getter for admin dashboards. Returns today's count for
// a workspace + counter, or 0 if no row exists.
export async function getTodayCount(workspaceId, counterKey) {
  if (!workspaceId) return 0;
  const today = new Date().toISOString().slice(0, 10);
  try {
    const { rows } = await sql`
      SELECT count FROM daily_usage_counters
      WHERE workspace_id = ${workspaceId}
        AND counter_key = ${counterKey}
        AND day = ${today}::date
    `;
    return rows[0]?.count ?? 0;
  } catch {
    return 0;
  }
}
