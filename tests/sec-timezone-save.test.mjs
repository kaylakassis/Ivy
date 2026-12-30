// A time zone this server accepts but the database does not know
// ("US/Pacific-New" here) must never be stored, and one that is already
// stored must not stop the scheduled jobs for other businesses.
//   [1] the setup wizard's save refuses it (api/_lib/firstWin.js)
//   [2] the assistant's settings tool refuses it (api/_lib/ivyTools.js)
//   [3] with a bad value already stored for one business, the five jobs
//       that use the zone inside a query still run for everyone, and that
//       one business is treated as UTC.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-timezone-save.test.mjs
process.env.ADMIN_SECRET ||= 'test-admin-secret';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { prepareFirstWin } from '../api/_lib/firstWin.js';
import { runApprovedTool } from '../api/_lib/ivyTools.js';
import { invalidateCalendarSettings } from '../api/_lib/calendar.js';
import { fetchDueBookings } from '../api/cron/booking-reminders.js';
import { selectDueReviewRequests } from '../api/cron/review-requests.js';
import dueSoonCron from '../api/cron/invoice-due-soon.js';
import overdueCron from '../api/cron/invoice-overdue.js';
import recurringCron from '../api/cron/recurring-invoices.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

const BAD = 'US/Pacific-New';
const S = Date.now();
const users = [];
function mkRes() {
  return { statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; }, end() { return this; }, setHeader() {} };
}
const cronReq = (path) => ({ method: 'GET', url: path, query: {}, headers: { 'x-admin-secret': process.env.ADMIN_SECRET } });
const tzOf = async (ws) => (await sql`SELECT timezone FROM calendar_settings WHERE workspace_id = ${ws}`).rows[0]?.timezone ?? null;
const quiet = async (fn) => { try { return { value: await fn() }; } catch (err) { return { error: err }; } };

async function mkBiz(label) {
  const u = await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
    VALUES (${`tzs-${label}-${S}@example.com`}, 'x', ${label}, NOW()) RETURNING id`;
  users.push(u.rows[0].id);
  const w = await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u.rows[0].id}, ${label}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${w.rows[0].id}, ${label}, ${`tzs-${label}-${S}`})
    ON CONFLICT (workspace_id) DO UPDATE SET biz_name = ${label}`;
  await sql`INSERT INTO finance_settings (workspace_id, currency) VALUES (${w.rows[0].id}, 'USD')`.catch(() => {});
  return { userId: u.rows[0].id, wsId: w.rows[0].id };
}
async function mkInvoice(ws, number, dueOffsetDays) {
  const r = await sql.query(
    `INSERT INTO invoices (workspace_id, number, client_name, client_email, status, items, tax_rate, discount, due_date)
     VALUES ($1, $2, 'C', 'pay@example.com', 'sent', '[{"quantity":1,"rate":100}]'::jsonb, 0, 0, CURRENT_DATE + (${Number(dueOffsetDays)}))
     RETURNING id`, [ws, number]);
  return r.rows[0].id;
}

async function run() {
  await ensureSchemaApplied();
  let nodeAccepts = true;
  try { new Intl.DateTimeFormat('en-US', { timeZone: BAD }); } catch { nodeAccepts = false; }
  const pgKnows = (await sql`SELECT 1 FROM pg_timezone_names WHERE name = ${BAD}`).rows.length > 0;
  if (!nodeAccepts || pgKnows) {
    // Nothing to test on a machine where the two agree about this name.
    console.log(`\nSKIPPED: this machine's Node ${nodeAccepts ? 'accepts' : 'rejects'} ${BAD} and its Postgres ${pgKnows ? 'knows' : 'does not know'} it`);
    return;
  }
  const good = await mkBiz('good');
  const bad = await mkBiz('bad');

  console.log('\n[1] setup wizard');
  await prepareFirstWin(good.wsId, { timezone: 'America/Chicago' });
  assert(await tzOf(good.wsId) === 'America/Chicago', 'a real zone is saved');
  await prepareFirstWin(good.wsId, { timezone: BAD });
  assert(await tzOf(good.wsId) === 'America/Chicago', `a zone the database does not know is not saved (${await tzOf(good.wsId)})`);

  console.log('\n[2] assistant settings tool');
  let out = await runApprovedTool('update_settings', { timezone: BAD }, { workspaceId: good.wsId, userId: good.userId });
  assert(!!out?.error && await tzOf(good.wsId) === 'America/Chicago', `refused, nothing stored (${out?.error || 'no error'})`);
  out = await runApprovedTool('update_settings', { timezone: 'America/Denver' }, { workspaceId: good.wsId, userId: good.userId });
  assert(!out?.error && await tzOf(good.wsId) === 'America/Denver', `a real zone still saves (${out?.error || 'ok'})`);

  console.log('\n[3] a bad value already stored for one business');
  await sql`UPDATE calendar_settings SET timezone = ${BAD} WHERE workspace_id = ${bad.wsId}`;
  invalidateCalendarSettings(bad.wsId);
  // Something for each job to find, for both businesses.
  const inv = {
    goodSoon: await mkInvoice(good.wsId, `TZ-GS-${S}`, 2), badSoon: await mkInvoice(bad.wsId, `TZ-BS-${S}`, 2),
    goodPast: await mkInvoice(good.wsId, `TZ-GP-${S}`, -3), badPast: await mkInvoice(bad.wsId, `TZ-BP-${S}`, -3),
  };
  for (const b of [good, bad]) {
    await sql`INSERT INTO bookings (workspace_id, client_name, client_email, date, start_min, end_min)
      VALUES (${b.wsId}, 'Client', 'c@example.com', CURRENT_DATE + 1, 600, 660)`;
    await sql`INSERT INTO recurring_invoices (workspace_id, name, client_name, client_email, items, cadence, next_run_at, status, auto_send)
      VALUES (${b.wsId}, 'Monthly', 'C', 'pay@example.com', '[{"description":"x","quantity":1,"rate":50}]'::jsonb, 'monthly', CURRENT_DATE - 1, 'active', FALSE)`;
  }

  let q = await quiet(() => fetchDueBookings(null));
  assert(!q.error, `booking reminders: the batch query runs (${q.error?.message || 'ok'})`);
  q = await quiet(() => selectDueReviewRequests());
  assert(!q.error, `review requests: the batch query runs (${q.error?.message || 'ok'})`);

  let r = mkRes();
  await quiet(() => dueSoonCron(cronReq('/api/cron/invoice-due-soon'), r));
  const stamped = async (id) => !!(await sql`SELECT due_soon_reminder_sent_at FROM invoices WHERE id = ${id}`).rows[0]?.due_soon_reminder_sent_at;
  assert(r.statusCode === 200, `due-soon reminders: the job finishes (${r.statusCode})`);
  assert(await stamped(inv.goodSoon), 'due-soon reminders: the other business still gets its reminder');
  assert(await stamped(inv.badSoon), 'due-soon reminders: the business with the bad zone is handled as UTC');

  r = mkRes();
  await quiet(() => overdueCron(cronReq('/api/cron/invoice-overdue'), r));
  const statusOf = async (id) => (await sql`SELECT status FROM invoices WHERE id = ${id}`).rows[0]?.status;
  assert(r.statusCode === 200, `overdue invoices: the job finishes (${r.statusCode})`);
  assert(await statusOf(inv.goodPast) === 'overdue', `overdue invoices: the other business's late invoice is marked (${await statusOf(inv.goodPast)})`);
  assert(await statusOf(inv.badPast) === 'overdue', `overdue invoices: the bad-zone business is handled as UTC (${await statusOf(inv.badPast)})`);

  r = mkRes();
  await quiet(() => recurringCron(cronReq('/api/cron/recurring-invoices'), r));
  const issued = async (ws) => Number((await sql`SELECT occurrences_run FROM recurring_invoices WHERE workspace_id = ${ws}`).rows[0]?.occurrences_run || 0);
  assert(r.statusCode === 200, `recurring invoices: the job finishes (${r.statusCode})`);
  assert(await issued(good.wsId) === 1, `recurring invoices: the other business's invoice is issued (${await issued(good.wsId)})`);
  assert(await issued(bad.wsId) === 1, `recurring invoices: the bad-zone business is handled as UTC (${await issued(bad.wsId)})`);
}

run()
  .catch((err) => { fail++; console.error('Fatal:', err.message, err.stack); })
  .finally(async () => {
    // The bad zone must not outlive this file: other suites share the jobs.
    try { await sql`UPDATE calendar_settings SET timezone = NULL WHERE timezone = ${BAD}`; } catch { /* best-effort cleanup */ }
    try { if (users.length) await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]); } catch { /* best-effort cleanup */ }
    console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  });
