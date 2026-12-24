// A business whose owner deleted their account stops billing its clients.
//
// Deleting an account keeps everything for 30 days so it can be restored.
// The daily recurring-invoice job did not look at that: for those 30 days
// it kept minting invoices, charging clients' saved cards and emailing
// receipts for a business nobody could sign in to.
//
//   [1] the daily job produces nothing for a deleted owner's business, and
//       still runs a live one
//   [2] the charge itself refuses for a deleted owner (retries and the
//       recovery sweep reach a card through the same function)
//   [3] restoring the account skips the periods that fell due while it was
//       deleted; it does not bill them all at once
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/deleted-owner-billing.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.STRIPE_SECRET_KEY = 'sk_test_deleted_owner';
process.env.CRON_SECRET = 'cron-deleted-owner-test';
process.env.APP_URL ||= 'https://www.joinivy.ai';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { chargeInvoiceAutopay } from '../api/_lib/autopay.js';
import { skipMissedRecurringPeriods, advanceDate } from '../api/_lib/recurring.js';
import cronHandler from '../api/cron/recurring-invoices.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const daysFromToday = (n) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

// Nothing may reach the payment provider in this suite; every call is recorded.
const outbound = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => { outbound.push({ url: String(url), method: init.method || 'GET' }); return json({ id: 'x' }); };
const stripeCalls = () => outbound.filter((c) => /api\.stripe\.com/.test(c.url));

function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s ?? this.body; return this; },
  };
}
async function cron() {
  const res = mkRes();
  await cronHandler({ method: 'GET', headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }, query: {} }, res);
  return res;
}

async function run() {
  await ensureSchemaApplied();
  const mkBiz = async (label, { deleted = false } = {}) => {
    const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at, deleted_at)
      VALUES (${`dob-${label}-${S}@example.com`}, 'x', ${label}, NOW(), '2026-05-05', NOW(), ${deleted ? new Date() : null}) RETURNING id`).rows[0].id;
    const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
      VALUES (${uid}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
    await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone) VALUES (${wid}, ${`${label} Studio`}, ${`dob-${label}-${S}`}, 'UTC')
      ON CONFLICT (workspace_id) DO UPDATE SET timezone = 'UTC'`;
    const cid = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${wid}, 'Casey', ${`dob-c-${label}-${S}@example.com`}, 'active') RETURNING id`).rows[0].id;
    return { uid, wid, cid };
  };
  const mkSchedule = (biz, name, { next, cadence = 'weekly', status = 'active', end = null } = {}) => sql`
    INSERT INTO recurring_invoices (workspace_id, client_id, client_name, name, items, cadence, next_run_at, status, auto_send, end_date)
    VALUES (${biz.wid}, ${biz.cid}, 'Casey', ${name}, ${JSON.stringify([{ id: 'l1', description: 'Weekly session', quantity: 1, rate: 80 }])}::jsonb,
            ${cadence}, ${next}, ${status}, FALSE, ${end})
    RETURNING id`.then((r) => r.rows[0].id);
  const sched = (id) => sql`SELECT next_run_at::text AS next, status, occurrences_run FROM recurring_invoices WHERE id = ${id}`.then((r) => r.rows[0]);
  const invoicesFor = (id) => sql`SELECT COUNT(*)::int AS n FROM invoices WHERE recurring_invoice_id = ${id}`.then((r) => r.rows[0].n);

  const live = await mkBiz('live');
  const gone = await mkBiz('gone', { deleted: true });
  const today = daysFromToday(0);
  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] the daily job');
    const liveSched = await mkSchedule(live, 'Live weekly', { next: today });
    const goneSched = await mkSchedule(gone, 'Gone weekly', { next: today });
    const goneOld = await mkSchedule(gone, 'Gone weekly, 3 periods behind', { next: daysFromToday(-21) });
    let r = await cron();
    assert(r.statusCode === 200, `the job ran (${r.statusCode})`);
    assert(await invoicesFor(liveSched) === 1 && (await sched(liveSched)).next === advanceDate(today, 'weekly'), 'a live business: its invoice is made and the schedule moves on a week');
    assert(await invoicesFor(goneSched) === 0 && await invoicesFor(goneOld) === 0, "a deleted owner's business: no invoice is made");
    assert((await sched(goneSched)).next === today && (await sched(goneOld)).next === daysFromToday(-21) && (await sched(goneSched)).occurrences_run === 0, 'and its schedules are left exactly as they were');
    r = await cron();
    assert(await invoicesFor(liveSched) === 1 && await invoicesFor(goneSched) === 0, 'running the job again changes nothing');
    // Data already purged counts as gone too.
    const purged = await mkBiz('purged');
    await sql`UPDATE workspaces SET data_purged_at = NOW() WHERE id = ${purged.wid}`;
    const purgedSched = await mkSchedule(purged, 'Purged weekly', { next: today });
    await cron();
    assert(await invoicesFor(purgedSched) === 0, 'a business whose data has been purged produces nothing either');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] the charge itself');
    const mkInvoice = (biz, schedId) => sql.query(
      `INSERT INTO invoices (workspace_id, number, client_id, client_name, issue_date, due_date, items, status, recurring_invoice_id)
       VALUES ($1,$2,$3,'Casey',CURRENT_DATE,CURRENT_DATE,$4::jsonb,'sent',$5) RETURNING id`,
      [biz.wid, `INV-DOB-${Math.random().toString(36).slice(2, 8)}`, biz.cid, JSON.stringify([{ id: 'l1', description: 'X', quantity: 1, rate: 80 }]), schedId],
    ).then((x) => x.rows[0].id);
    outbound.length = 0;
    const goneInv = await mkInvoice(gone, goneSched);
    let out = await chargeInvoiceAutopay({ workspaceId: gone.wid, invoiceId: goneInv });
    assert(out.outcome === 'on_hold' && stripeCalls().length === 0, `deleted owner: the charge is refused before anything reaches the card (${out.outcome})`);
    out = await chargeInvoiceAutopay({ workspaceId: gone.wid, invoiceId: goneInv, retry: true });
    assert(out.outcome === 'on_hold' && stripeCalls().length === 0, 'a retry is refused the same way');
    const purgedInv = await mkInvoice(purged, purgedSched);
    out = await chargeInvoiceAutopay({ workspaceId: purged.wid, invoiceId: purgedInv });
    assert(out.outcome === 'on_hold', 'purged business: refused');
    const liveInv = await mkInvoice(live, liveSched);
    out = await chargeInvoiceAutopay({ workspaceId: live.wid, invoiceId: liveInv });
    assert(out.outcome !== 'on_hold', `a live business is not held back by this check (${out.outcome}: no approval on file, which is its own answer)`);
    const inv = (await sql`SELECT status, autopay_status FROM invoices WHERE id = ${goneInv}`).rows[0];
    assert(inv.status === 'sent' && inv.autopay_status == null, "the deleted owner's invoice is left untouched, so it can run normally after a restore");

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] restoring the account');
    const monthlyOld = await mkSchedule(gone, 'Gone monthly, 2 months behind', { next: daysFromToday(-65), cadence: 'monthly' });
    const paused = await mkSchedule(gone, 'Gone paused', { next: daysFromToday(-21), status: 'paused' });
    const ending = await mkSchedule(gone, 'Gone weekly, ended while away', { next: daysFromToday(-21), end: daysFromToday(-10) });
    const future = await mkSchedule(gone, 'Gone weekly, not due yet', { next: daysFromToday(5) });
    const moved = await skipMissedRecurringPeriods(gone.uid);
    let s = await sched(goneOld);
    assert(s.next >= today && s.next < daysFromToday(7) && s.status === 'active', `a weekly schedule 3 periods behind moves to its next date from today (${s.next})`);
    assert(s.occurrences_run === 0 && await invoicesFor(goneOld) === 0, 'the missed periods are skipped, not billed');
    s = await sched(monthlyOld);
    assert(s.next >= today && s.next <= daysFromToday(31), `a monthly schedule moves to its next date from today (${s.next})`);
    assert((await sched(goneSched)).next === today, 'a schedule due today stays due today');
    assert((await sched(paused)).next === daysFromToday(-21) && (await sched(paused)).status === 'paused', 'a paused schedule is not touched');
    assert((await sched(ending)).status === 'ended', 'a schedule whose end date passed while the account was deleted is ended');
    assert((await sched(future)).next === daysFromToday(5), 'a schedule that was not due is not touched');
    assert(moved === 3, `three schedules were moved (${moved})`);
    assert((await sched(liveSched)).next === advanceDate(today, 'weekly'), "another owner's schedules are not touched");
    assert(await skipMissedRecurringPeriods(gone.uid) === 0, 'doing it again moves nothing');
    // The account is back: the next daily run bills today's period once, and
    // none of the skipped ones.
    await sql`UPDATE users SET deleted_at = NULL WHERE id = ${gone.uid}`;
    await cron();
    const total = (await sql`SELECT COUNT(*)::int AS n FROM invoices WHERE workspace_id = ${gone.wid} AND recurring_invoice_id IS NOT NULL AND id NOT IN (${goneInv})`).rows[0].n;
    const expected = 1 + ((await sched(goneOld)).occurrences_run) + ((await sched(monthlyOld)).occurrences_run);
    assert((await sched(goneSched)).occurrences_run === 1 && (await sched(goneSched)).next === advanceDate(today, 'weekly'), "after the restore, today's period is billed once and the schedule moves on");
    assert(total === expected && total <= 3, `no back-billing: ${total} invoice(s) made, one per schedule actually due today`);

    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const restoreSrc = fs.readFileSync(path.join(root, 'api/account/restore.js'), 'utf8');
    assert(/await skipMissedRecurringPeriods\(u\.id\)/.test(restoreSrc) && restoreSrc.indexOf('skipMissedRecurringPeriods(u.id)') > restoreSrc.indexOf('await restoreRow(finalEmail)'), 'the restore endpoint does this as soon as the account is back');
  } finally {
    for (const b of [live, gone]) await sql`DELETE FROM users WHERE id = ${b.uid}`.catch(() => {});
    await sql`DELETE FROM users WHERE email = ${`dob-purged-${S}@example.com`}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
