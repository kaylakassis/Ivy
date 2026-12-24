// An email that fails to send is treated as failed.
//
// The email sender reports a failed send by RETURNING { ok: false }; it
// does not throw. Two scheduled jobs only looked for a throw:
//   - appointment reminders counted the failed email as sent and kept its
//     claim, so the client was never reminded;
//   - a recurring invoice stayed marked "sent", with a live link nobody
//     had been given, and the owner was never told.
//
//   [1] a client's reminder email that fails is retried on the next run,
//       and is sent exactly once
//   [2] a client who switched reminder emails off is not retried forever
//   [3] the owner's own reminder: retried when email is its only channel
//   [4] a recurring invoice whose email fails goes back to draft, the
//       owner is told, and the next one in the series is not affected
//
// Run: node --import ./tests/bootstrap.mjs ./tests/reminder-email-failure.test.mjs
process.env.APP_URL = 'https://www.joinivy.ai';
process.env.CRON_SECRET = 'reminder-failure-test';

import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { fetchDueBookings, remindBooking } from '../api/cron/booking-reminders.js';
import recurringCron from '../api/cron/recurring-invoices.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const em = (k) => `ref-${S}-${k}@example.com`;

// The email provider: up, or down (answers 500 to everything).
let providerDown = false;
const mails = [];
const attempts = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('resend.com')) {
    const body = JSON.parse(init.body);
    attempts.push(body);
    if (providerDown) return new Response(JSON.stringify({ message: 'provider is down' }), { status: 500, headers: { 'content-type': 'application/json' } });
    mails.push(body);
    return new Response(JSON.stringify({ id: 'em_test' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const to = (m) => (Array.isArray(m.to) ? m.to : [m.to]).map((x) => String(x).toLowerCase());
const mailsTo = (a) => mails.filter((m) => to(m).includes(a.toLowerCase()));
const attemptsTo = (a) => attempts.filter((m) => to(m).includes(a.toLowerCase()));

async function mkOwner(name, settings = {}) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${em(`owner-${name}`)}, 'x', ${name}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0];
  const w = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u.id}, ${`${name} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0];
  await sql`INSERT INTO calendar_settings (workspace_id, slug, biz_name, timezone, client_reminders, owner_reminders)
            VALUES (${w.id}, ${`ref-${name}-${S}`.toLowerCase()}, ${`${name} Studio`}, 'UTC',
                    ${settings.clients ? JSON.stringify(settings.clients) : null}::jsonb, ${settings.owner ? JSON.stringify(settings.owner) : null}::jsonb)
            ON CONFLICT (workspace_id) DO UPDATE SET biz_name = EXCLUDED.biz_name, timezone = 'UTC',
              client_reminders = EXCLUDED.client_reminders, owner_reminders = EXCLUDED.owner_reminders`;
  return { id: u.id, email: em(`owner-${name}`), ws: w.id };
}
async function mkBooking(ws, client, minsFromNow = 62) {
  const startMs = Math.floor((Date.now() + minsFromNow * 60000) / 60000) * 60000;
  const d = new Date(startMs);
  return (await sql.query(
    `INSERT INTO bookings (workspace_id, client_id, client_name, client_email, date, start_min, end_min, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, NOW() - INTERVAL '2000 minutes') RETURNING id`,
    [ws, client.id, client.name, client.email, d.toISOString().slice(0, 10), d.getUTCHours() * 60 + d.getUTCMinutes(),
      Math.min(1439, d.getUTCHours() * 60 + d.getUTCMinutes() + 60)])).rows[0].id;
}
// One run of the reminder job for one booking, with the job's own query.
async function tick(bookingId) {
  let cursor = null;
  for (let i = 0; i < 200; i++) {
    // eslint-disable-next-line no-await-in-loop
    const { rows } = await fetchDueBookings(cursor);
    if (rows.length === 0) return null;
    const r = rows.find((x) => x.id === bookingId);
    if (r) return remindBooking(r);
    const last = rows[rows.length - 1];
    cursor = { date: last.date instanceof Date ? last.date.toISOString().slice(0, 10) : last.date, startMin: last.start_min, id: last.id };
  }
  return null;
}
const stamps = async (id) => (await sql`SELECT reminders_sent, owner_reminders_sent FROM bookings WHERE id = ${id}`).rows[0];
const realStamps = (o) => Object.entries(o || {}).filter(([, v]) => v !== 'skipped').map(([k]) => k);

async function run() {
  await ensureSchemaApplied();
  // Client reminders by email only, one hour before; the owner's own
  // reminders off, so [1] and [2] are about the client's email alone.
  const A = await mkOwner('A', { clients: { minutes: [60], channels: { email: true, sms: false, push: false } }, owner: { enabled: false } });

  console.log('\n[1] a client reminder that fails is retried');
  const c1 = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${A.ws}, 'Rita Reminded', ${em('rita')}, 'active') RETURNING id, name, email`).rows[0];
  const b1 = await mkBooking(A.ws, c1);
  providerDown = true;
  let out = await tick(b1);
  assert(out && out.sent === 0 && out.failed === 1, `the run reports a failure, not a send (${JSON.stringify(out)})`);
  assert(attemptsTo(c1.email).length === 1 && mailsTo(c1.email).length === 0, 'the email was attempted and did not go');
  assert(realStamps((await stamps(b1)).reminders_sent).length === 0, 'the reminder is not marked as sent');
  out = await tick(b1);
  assert(out.failed === 1 && attemptsTo(c1.email).length === 2, 'still down: the next run tries again');
  providerDown = false;
  out = await tick(b1);
  assert(out.sent === 1 && out.failed === 0 && mailsTo(c1.email).length === 1, 'back up: the reminder goes out');
  assert(realStamps((await stamps(b1)).reminders_sent).join() === '60', 'and is marked sent');
  out = await tick(b1);
  assert(out.sent === 0 && mailsTo(c1.email).length === 1, 'a later run does not send it twice');

  console.log('\n[2] a client who switched emails off is not retried');
  const c2 = (await sql`INSERT INTO clients (workspace_id, name, email, stage, notification_prefs) VALUES (${A.ws}, 'Mo Muted', ${em('mo')}, 'active', ${JSON.stringify({ bookings: false })}::jsonb) RETURNING id, name, email`).rows[0];
  const b2 = await mkBooking(A.ws, c2, 63);
  out = await tick(b2);
  assert(out.failed === 0 && attemptsTo(c2.email).length === 0, `their choice is not a failure and nothing is sent (${JSON.stringify(out)})`);
  assert(realStamps((await stamps(b2)).reminders_sent).join() === '60', 'the beat is settled, so it is not tried again every run');
  out = await tick(b2);
  assert(attemptsTo(c2.email).length === 0, 'the next run leaves it alone');

  console.log('\n[3] the owner\'s own reminder');
  const B = await mkOwner('B', { clients: { enabled: false }, owner: { minutes: [60], channels: { email: true, push: false } } });
  const c3 = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${B.ws}, 'Cal Client', ${em('cal')}, 'active') RETURNING id, name, email`).rows[0];
  const b3 = await mkBooking(B.ws, c3, 64);
  providerDown = true;
  out = await tick(b3);
  assert(out.failed === 1 && attemptsTo(B.email).length === 1 && mailsTo(B.email).length === 0, `email is the only channel and it failed (${JSON.stringify(out)})`);
  assert(realStamps((await stamps(b3)).owner_reminders_sent).length === 0, 'so the reminder is not marked as sent');
  providerDown = false;
  out = await tick(b3);
  assert(mailsTo(B.email).length === 1 && realStamps((await stamps(b3)).owner_reminders_sent).join() === '60', 'the next run sends it');
  out = await tick(b3);
  assert(mailsTo(B.email).length === 1, 'once');
  // With push on as well, the push already reached the owner: no retry,
  // so the push is never sent twice.
  const C = await mkOwner('C', { clients: { enabled: false }, owner: { minutes: [60], channels: { email: true, push: true } } });
  const c4 = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${C.ws}, 'Pat Client', ${em('pat')}, 'active') RETURNING id, name, email`).rows[0];
  const b4 = await mkBooking(C.ws, c4, 65);
  providerDown = true;
  out = await tick(b4);
  providerDown = false;
  assert(out.failed === 1 && realStamps((await stamps(b4)).owner_reminders_sent).join() === '60', 'with push on, a failed email does not reopen the reminder');
  out = await tick(b4);
  assert(attemptsTo(C.email).length === 1, 'and is not retried (the push went)');

  console.log('\n[4] a recurring invoice whose email fails');
  const c5 = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${A.ws}, 'Ivo Invoiced', ${em('ivo')}, 'active') RETURNING id, name, email`).rows[0];
  const items = JSON.stringify([{ id: 'li1', description: 'Monthly coaching', quantity: 1, rate: 100 }]);
  const series = (await sql`
    INSERT INTO recurring_invoices (workspace_id, name, client_id, client_name, client_email, items, tax_rate, discount, cadence, next_run_at, status, auto_send, currency)
    VALUES (${A.ws}, 'Coaching retainer', ${c5.id}, ${c5.name}, ${c5.email}, ${items}::jsonb, 0, 0, 'monthly', CURRENT_DATE - 1, 'active', TRUE, 'USD')
    RETURNING id`).rows[0].id;
  const cron = async () => {
    const res = { statusCode: 200, body: null, headers: {}, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
    await recurringCron({ method: 'GET', headers: { authorization: `Bearer ${process.env.CRON_SECRET}` }, query: {} }, res);
    return res;
  };
  const invoices = async () => (await sql`SELECT id, number, status, sent_at, view_token_hash, activity FROM invoices WHERE workspace_id = ${A.ws} AND client_id = ${c5.id} ORDER BY created_at`).rows;
  const notes = async (title) => (await sql`SELECT title, body FROM notifications WHERE user_id = ${A.id} AND title = ${title}`).rows;
  providerDown = true;
  let res = await cron();
  providerDown = false;
  assert(res.statusCode === 200, `the job finished (${res.statusCode})`);
  let invs = await invoices();
  assert(invs.length === 1, `the invoice was created (${invs.length})`);
  assert(attemptsTo(c5.email).length === 1 && mailsTo(c5.email).length === 0, 'its email was attempted and did not go');
  assert(invs[0].status === 'draft' && invs[0].sent_at === null && invs[0].view_token_hash === null, `it is back in draft with no live link (${invs[0].status})`);
  assert((invs[0].activity || []).some((a) => a.kind === 'send-failed'), 'its history says the send failed');
  const told = await notes('Invoice not sent');
  assert(told.length === 1 && told[0].body.includes(invs[0].number) && /saved as a draft/.test(told[0].body), `the owner is told (${told[0]?.body})`);
  assert(!/[—–]/.test(told[0]?.body || ''), 'no em or en dash in the notice');
  const sched = (await sql`SELECT next_run_at > CURRENT_DATE AS moved, occurrences_run FROM recurring_invoices WHERE id = ${series}`).rows[0];
  assert(sched.moved === true && sched.occurrences_run === 1, 'the series has moved on to its next date: no second invoice for the same period');
  res = await cron();
  assert((await invoices()).length === 1, 'running the job again makes no duplicate');
  // The next one in the series, with the provider back, is sent normally.
  await sql`UPDATE recurring_invoices SET next_run_at = CURRENT_DATE - 1 WHERE id = ${series}`;
  res = await cron();
  invs = await invoices();
  assert(invs.length === 2 && invs[1].status === 'sent' && !!invs[1].view_token_hash && mailsTo(c5.email).length === 1, 'the next invoice goes out and is marked sent');
  assert((await notes('Invoice not sent')).length === 1, 'with no "not sent" notice for it');

  console.log('\n[5] source');
  const rem = fs.readFileSync(new URL('../api/cron/booking-reminders.js', import.meta.url), 'utf8');
  const rec = fs.readFileSync(new URL('../api/cron/recurring-invoices.js', import.meta.url), 'utf8');
  assert(/const out = await sendReminder\(/.test(rem) && /if \(out\?\.ok === false\) throw/.test(rem), 'the reminder job reads the sender\'s answer');
  assert(/const out = await sendEmailToClient\(/.test(rec) && /if \(out\?\.ok === false\) throw/.test(rec), 'the invoice job reads the sender\'s answer');

  await sql`DELETE FROM notifications WHERE user_id IN (${A.id}, ${B.id}, ${C.id})`;
  await sql`DELETE FROM workspaces WHERE id IN (${A.ws}, ${B.ws}, ${C.ws})`;
  await sql`DELETE FROM users WHERE id IN (${A.id}, ${B.id}, ${C.id})`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
