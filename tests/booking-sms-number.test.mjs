// Booking texts go only to the number the client agreed to be texted on.
//
// Consent to texts lives on the client record, next to the number it was
// given for. A public booking is matched to a client record by EMAIL and
// carries whatever phone number was typed on the form. The texts used to
// go to the typed number while consent was read from the record: anyone
// who knew a consenting client's email could book with it and make Ivy
// text any number they liked.
//
//   [1] bookingSmsTarget: the rule
//   [2] reminders (the scheduled job's own query and sender)
//   [3] the booking confirmation
//   [4] the "that time is not available" notice for a declined request
//   [5] every booking text goes through the rule
//
// Run: node --import ./tests/bootstrap.mjs ./tests/booking-sms-number.test.mjs
process.env.APP_URL = 'https://www.joinivy.ai';
process.env.IVY_TWILIO_ACCOUNT_SID = 'AC_booking_sms_test';
process.env.IVY_TWILIO_AUTH_TOKEN = 'booking_sms_test_token';
process.env.IVY_TWILIO_FROM_NUMBER = '+15005550006';

import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { bookingSmsTarget } from '../api/_lib/sms.js';
import { fetchDueBookings, remindBooking } from '../api/cron/booking-reminders.js';
import { notifyNewBooking } from '../api/_lib/bookingNotify.js';
import { declineBookingRequest } from '../api/_lib/bookingRequests.js';

// Notices are sent after the answer (api/_lib/keepAlive.js). Collect that
// background work the way the host does, so the test can wait for it.
const background = [];
globalThis[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: (p) => { background.push(p); } }) };
async function drainKeepAlive() {
  while (background.length) {
    // eslint-disable-next-line no-await-in-loop
    await background.shift();
  }
}

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now()}${Math.floor(Math.random() * 1000)}`;

const mails = [];
const texts = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes('resend.com')) {
    mails.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ id: 'em_test' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (u.includes('api.twilio.com')) {
    texts.push(Object.fromEntries(new URLSearchParams(String(init.body || ''))));
    return new Response(JSON.stringify({ sid: 'SM_test', status: 'queued' }), { status: 201, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
};
const textsTo = (n) => texts.filter((t) => t.To === n);
const to = (m) => (Array.isArray(m.to) ? m.to : [m.to]).map((x) => String(x).toLowerCase());
const mailsTo = (addr) => mails.filter((m) => to(m).includes(addr.toLowerCase()));

// Numbers nobody else in the test database has.
const rnd = () => String(Math.floor(Math.random() * 1e7)).padStart(7, '0');
const ON_FILE = `+1512${rnd()}`;   // the number the client agreed to be texted on
const STRANGER = `+1737${rnd()}`;  // a number nobody agreed anything for
const pretty = (e164) => `(${e164.slice(2, 5)}) ${e164.slice(5, 8)}-${e164.slice(8)}`;

async function mkBooking({ ws, client, phone, minsFromNow = 62, request = false }) {
  const startMs = Math.floor((Date.now() + minsFromNow * 60000) / 60000) * 60000;
  const d = new Date(startMs);
  const date = d.toISOString().slice(0, 10);
  const startMin = d.getUTCHours() * 60 + d.getUTCMinutes();
  return (await sql.query(
    `INSERT INTO bookings (workspace_id, client_id, client_name, client_email, client_phone, date, start_min, end_min, created_at, requested_at, request_expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, NOW() - INTERVAL '2000 minutes', $9, $10) RETURNING id`,
    [ws, client.id, client.name, client.email, phone, date, startMin, Math.min(1439, startMin + 60),
      request ? new Date().toISOString() : null, request ? new Date(Date.now() + 86400000).toISOString() : null],
  )).rows[0].id;
}
// The scheduled job's own candidate rows for these bookings.
async function dueRows(ids) {
  const want = new Set(ids);
  const found = [];
  let cursor = null;
  for (let i = 0; i < 200; i++) {
    // eslint-disable-next-line no-await-in-loop
    const { rows } = await fetchDueBookings(cursor);
    if (rows.length === 0) break;
    for (const r of rows) if (want.has(r.id)) found.push(r);
    const last = rows[rows.length - 1];
    cursor = { date: last.date instanceof Date ? last.date.toISOString().slice(0, 10) : last.date, startMin: last.start_min, id: last.id };
  }
  return found;
}

async function run() {
  await ensureSchemaApplied();

  console.log('\n[1] the rule');
  const now = new Date().toISOString();
  assert(bookingSmsTarget({ bookingPhone: ON_FILE, recordPhone: ON_FILE, consentAt: now }) === ON_FILE, 'same number, consent given: text it');
  assert(bookingSmsTarget({ bookingPhone: pretty(ON_FILE), recordPhone: ON_FILE, consentAt: now }) === ON_FILE, 'same number typed another way: text the number on file');
  assert(bookingSmsTarget({ bookingPhone: STRANGER, recordPhone: ON_FILE, consentAt: now }) === null, 'a different number: no text');
  assert(bookingSmsTarget({ bookingPhone: ON_FILE, recordPhone: ON_FILE, consentAt: null }) === null, 'no consent: no text');
  assert(bookingSmsTarget({ bookingPhone: ON_FILE, recordPhone: ON_FILE, consentAt: now, stoppedAt: now }) === null, 'texted STOP: no text');
  assert(bookingSmsTarget({ bookingPhone: STRANGER, recordPhone: null, consentAt: now }) === null, 'consent with no number on file covers nothing');
  assert(bookingSmsTarget({ bookingPhone: null, recordPhone: ON_FILE, consentAt: now }) === ON_FILE, 'a booking with no number of its own uses the one on file');
  assert(bookingSmsTarget({ bookingPhone: null, recordPhone: ON_FILE, consentAt: now, requireBookingPhone: true }) === null, 'unless the caller only texts bookings that carry a number');
  assert(bookingSmsTarget({ bookingPhone: 'not a number', recordPhone: ON_FILE, consentAt: now }) === null, 'something that is not a number: no text');

  // One business, one client who agreed to texts on ON_FILE.
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`bsn-owner-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const ws = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, 'Texting Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, slug, biz_name, timezone)
            VALUES (${ws}, ${`bsn-${S}`}, 'Texting Studio', 'UTC')
            ON CONFLICT (workspace_id) DO UPDATE SET biz_name = EXCLUDED.biz_name, timezone = 'UTC'`;
  const client = (await sql`INSERT INTO clients (workspace_id, name, email, stage, phone, sms_consent_at)
    VALUES (${ws}, 'Consenting Client', ${`bsn-client-${S}@example.com`}, 'active', ${ON_FILE}, NOW())
    RETURNING id, name, email`).rows[0];

  console.log('\n[2] reminders');
  // Someone who knows the client's email books with a stranger's number.
  const bStranger = await mkBooking({ ws, client, phone: STRANGER });
  const bSame = await mkBooking({ ws, client, phone: pretty(ON_FILE), minsFromNow: 63 });
  const bNone = await mkBooking({ ws, client, phone: null, minsFromNow: 64 });
  const rows = await dueRows([bStranger, bSame, bNone]);
  assert(rows.length === 3, `the job picks up all three bookings (${rows.length})`);
  texts.length = 0; mails.length = 0;
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    await remindBooking(r);
  }
  assert(textsTo(STRANGER).length === 0, 'the stranger\'s number is never texted');
  assert(textsTo(ON_FILE).length === 2, `the two bookings that are the client's own number (or name none) text the number on file (${textsTo(ON_FILE).length})`);
  assert(texts.every((t) => t.To === ON_FILE), `no text went anywhere else (${JSON.stringify(texts.map((t) => t.To))})`);
  assert(mailsTo(client.email).length === 3, `all three bookings still get their email reminder (${mailsTo(client.email).length})`);
  const stamp = (await sql`SELECT sms_sent FROM bookings WHERE id = ${bStranger}`).rows[0].sms_sent || {};
  assert(Object.values(stamp).every((v) => v === 'skipped') || Object.keys(stamp).length === 0, 'nothing is recorded as texted for the stranger\'s booking');

  console.log('\n[3] the booking confirmation');
  texts.length = 0; mails.length = 0;
  const cStranger = await mkBooking({ ws, client, phone: STRANGER, minsFromNow: 3000 });
  await notifyNewBooking({ workspaceId: ws, bookingId: cStranger, source: 'public' });
  await drainKeepAlive();
  assert(texts.length === 0, `a booking that names a stranger's number sends no confirmation text (${JSON.stringify(texts.map((t) => t.To))})`);
  assert(mailsTo(client.email).length === 1, 'the confirmation email still goes to the client');
  texts.length = 0;
  const cSame = await mkBooking({ ws, client, phone: pretty(ON_FILE), minsFromNow: 3100 });
  await notifyNewBooking({ workspaceId: ws, bookingId: cSame, source: 'public' });
  await drainKeepAlive();
  assert(textsTo(ON_FILE).length === 1 && texts.length === 1, 'the client\'s own number gets the confirmation text');
  texts.length = 0;
  const cNone = await mkBooking({ ws, client, phone: null, minsFromNow: 3200 });
  await notifyNewBooking({ workspaceId: ws, bookingId: cNone, source: 'public' });
  await drainKeepAlive();
  assert(texts.length === 0, 'a booking with no number is not texted a confirmation (as before)');

  console.log('\n[4] a declined request');
  texts.length = 0; mails.length = 0;
  const rStranger = await mkBooking({ ws, client, phone: STRANGER, minsFromNow: 4000, request: true });
  let out = await declineBookingRequest({ workspaceId: ws, bookingId: rStranger, userId: uid });
  await drainKeepAlive();
  assert(out.ok === true, 'declined');
  assert(texts.length === 0, `the stranger's number is not texted the notice (${JSON.stringify(texts.map((t) => t.To))})`);
  assert(mailsTo(client.email).length === 1, 'the email notice still goes');
  texts.length = 0;
  const rSame = await mkBooking({ ws, client, phone: ON_FILE, minsFromNow: 4100, request: true });
  out = await declineBookingRequest({ workspaceId: ws, bookingId: rSame, userId: uid });
  await drainKeepAlive();
  assert(textsTo(ON_FILE).length === 1 && texts.length === 1, 'the client\'s own number gets the notice');

  console.log('\n[5] every booking text goes through the rule');
  for (const f of ['api/_lib/bookingNotify.js', 'api/cron/booking-reminders.js', 'api/_lib/bookingRequests.js']) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert(/bookingSmsTarget\(/.test(src), `${f} uses bookingSmsTarget`);
    assert(!/phone:\s*(ctx|r)\.client_phone/.test(src), `${f} never texts the booking's own number directly`);
  }

  await sql`DELETE FROM bookings WHERE workspace_id = ${ws}`;
  await sql`DELETE FROM clients WHERE workspace_id = ${ws}`;
  await sql`DELETE FROM calendar_settings WHERE workspace_id = ${ws}`;
  await sql`DELETE FROM workspaces WHERE id = ${ws}`;
  await sql`DELETE FROM users WHERE id = ${uid}`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
