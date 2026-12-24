// Booking with a package from the client portal follows the booking page's
// rules. It is the same booking made from another screen, but the endpoint
// checked less: a hidden service could be booked, a service that needs the
// owner's approval was confirmed on the spot, two times sent together
// could overlap each other, and two people could both keep one time.
//
//   [1] a service the owner has hidden cannot be booked
//   [2] a service that needs approval is held as a request; declining it
//       gives the session back; an ordinary service still books at once
//   [3] the times in one request cannot overlap, or sit closer together
//       than the gap the business keeps between appointments
//   [4] two clients after the same time at the same moment: one keeps it,
//       and the other gets every session back
//
// Run: node --import ./tests/bootstrap.mjs ./tests/package-booking-rules.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.APP_URL ||= 'https://www.joinivy.ai';
import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import meBookHandler from '../api/me/packages/[id]/book.js';
import { declineBookingRequest } from '../api/_lib/bookingRequests.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

const emails = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  if (/api\.resend\.com/.test(String(url))) {
    try { emails.push(JSON.parse(String(init.body))); } catch { emails.push({}); }
    return json({ id: `em_${emails.length}` });
  }
  return json({});
};
// Background sends: collect them so the test can wait for them.
const pending = [];
globalThis[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: (p) => pending.push(Promise.resolve(p).catch(() => {})) }) };
const settle = async () => { await new Promise((r) => setTimeout(r, 300)); while (pending.length) await pending.shift(); await new Promise((r) => setTimeout(r, 200)); };
const mailTo = (addr) => emails.filter((m) => (Array.isArray(m.to) ? m.to : [m.to]).map((x) => String(x).toLowerCase()).includes(addr.toLowerCase()));

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const HOST = 'www.joinivy.ai';
let ipN = 10;
const req = ({ method = 'GET', cookie, query = {}, body = {} } = {}) => ({
  method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', origin: `https://${HOST}`, host: HOST,
    'x-forwarded-for': `198.18.31.${(ipN++ % 250) + 1}`, ...(cookie ? { cookie } : {}) },
});
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
// Tuesdays well past the 24h notice. n picks the week.
function tue(n) {
  const d = new Date(Date.now() + (7 + n * 7) * 864e5);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

async function run() {
  await ensureSchemaApplied();
  const ownerEmail = `pbr-owner-${S}@example.com`;
  const owner = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${ownerEmail}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner}, 'Rules Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone) VALUES (${wid}, 'Rules Studio', ${`pbr-${S}`}, 'UTC')
    ON CONFLICT (workspace_id) DO UPDATE SET slug = ${`pbr-${S}`}, biz_name = 'Rules Studio', timezone = 'UTC'`;
  const svc = async (name, extra = {}) => (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes, visibility, require_approval)
    VALUES (${wid}, ${name}, 50, 60, ${extra.visibility || 'public'}, ${!!extra.approval}) RETURNING id`).rows[0].id;
  const open = await svc('Open Session');
  const hidden = await svc('Hidden Session', { visibility: 'only_me' });
  const linkOnly = await svc('Link Only Session', { visibility: 'private' });
  const approval = await svc('Approval Session', { approval: true });
  const mkClient = async (label) => {
    const email = `pbr-${label}-${S}@example.com`;
    const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${email}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    const c = (await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id) VALUES (${wid}, ${`${label} Client`}, ${email}, 'active', ${u}) RETURNING id`).rows[0].id;
    const cp = (await sql`INSERT INTO client_packages (workspace_id, client_id, name, credits_total, credits_remaining) VALUES (${wid}, ${c}, 'Ten Pack', 10, 10) RETURNING id`).rows[0].id;
    return { userId: u, clientId: c, email, cp, cookie: `ivy_session=${signSession(u)}` };
  };
  const ana = await mkClient('ana');
  const ben = await mkClient('ben');
  const left = async (who) => Number((await sql`SELECT credits_remaining FROM client_packages WHERE id = ${who.cp}`).rows[0].credits_remaining);
  const live = async (who) => (await sql`SELECT id, date::text AS date, start_min, requested_at, request_expires_at, cancelled_at FROM bookings WHERE client_package_id = ${who.cp} AND cancelled_at IS NULL ORDER BY date, start_min`).rows;
  const book = (who, serviceId, slots) => call(meBookHandler, req({ method: 'POST', cookie: who.cookie, query: { id: who.cp }, body: { serviceId, slots } }));
  const at = (date, startMin) => ({ date, startMin, endMin: startMin + 60 });

  console.log('\n[1] a hidden service');
  let r = await book(ana, hidden, [at(tue(0), 600)]);
  assert(r.statusCode === 400 && /not available to book/i.test(r.body?.error || ''), `refused (${r.statusCode} ${r.body?.error})`);
  assert((await left(ana)) === 10 && (await live(ana)).length === 0, 'no session used, nothing booked');
  r = await book(ana, linkOnly, [at(tue(0), 600)]);
  assert(r.statusCode === 200 && r.body.bookings.length === 1, `a link-only service is still bookable, as on the booking page (${r.statusCode})`);
  await sql`UPDATE bookings SET cancelled_at = NOW() WHERE client_package_id = ${ana.cp}`;
  await sql`UPDATE client_packages SET credits_remaining = 10 WHERE id = ${ana.cp}`;
  await settle(); emails.length = 0;

  console.log('\n[2] a service that needs the owner\'s approval');
  r = await book(ana, approval, [at(tue(1), 600)]);
  await settle();
  assert(r.statusCode === 200, `accepted (${r.statusCode} ${r.body?.error || ''})`);
  assert(r.body.isRequest === true && r.body.request && r.body.request.holdHours === 24 && !!r.body.request.expiresAt, 'the answer says it is a request and how long it is held');
  assert(r.body.bookings[0].status === 'requested' && r.body.bookings[0].isRequest === true, 'the booking is "requested", not confirmed');
  let rows = await live(ana);
  assert(rows.length === 1 && rows[0].requested_at && rows[0].request_expires_at, 'it is stored as a request with an expiry');
  assert((await left(ana)) === 9, 'the session is held while it waits');
  assert(mailTo(ana.email).some((m) => m.subject === 'We got your request'), 'the client is told the request was received');
  assert(!mailTo(ana.email).some((m) => /confirmed/i.test(m.subject || '')), 'and is not told it is confirmed');
  assert(mailTo(ownerEmail).some((m) => /^Booking request:/.test(m.subject || '')), 'the owner is asked to approve');
  assert(!mailTo(ownerEmail).some((m) => /^New booking/.test(m.subject || '')), 'and is not told it is a new booking');
  const declined = await declineBookingRequest({ workspaceId: wid, bookingId: rows[0].id });
  await settle();
  assert(declined.ok === true && (await left(ana)) === 10 && (await live(ana)).length === 0, 'declining gives the session back');
  emails.length = 0;
  r = await book(ana, open, [at(tue(1), 600)]);
  await settle();
  assert(r.statusCode === 200 && r.body.isRequest === false && r.body.request === null && r.body.bookings[0].status === 'confirmed', 'an ordinary service still books at once');
  rows = await live(ana);
  assert(rows.length === 1 && rows[0].requested_at === null, 'with nothing waiting on the owner');
  assert(mailTo(ana.email).some((m) => /^Booking confirmed/.test(m.subject || '')), 'and the usual confirmation');
  // Two sessions of an approval service: two requests.
  r = await book(ana, approval, [at(tue(2), 600), at(tue(3), 600)]);
  await settle();
  rows = (await live(ana)).filter((x) => x.requested_at);
  assert(r.statusCode === 200 && rows.length === 2 && (await left(ana)) === 7, 'several times at once become several requests');
  await sql`UPDATE bookings SET cancelled_at = NOW() WHERE client_package_id = ${ana.cp}`;
  await sql`UPDATE client_packages SET credits_remaining = 10 WHERE id = ${ana.cp}`;

  console.log('\n[3] times in one request');
  r = await book(ana, open, [at(tue(4), 600), at(tue(4), 630)]);
  assert(r.statusCode === 400 && /overlap/.test(r.body?.error || ''), `two overlapping times are refused (${r.statusCode} ${r.body?.error})`);
  assert((await left(ana)) === 10 && (await live(ana)).length === 0, 'nothing used, nothing booked');
  assert(!/[—–]/.test(r.body?.error || ''), 'no em or en dash in the message');
  r = await book(ana, open, [at(tue(4), 600), at(tue(4), 660)]);
  assert(r.statusCode === 200 && (await live(ana)).length === 2, 'back to back is fine when the business keeps no gap');
  await sql`UPDATE bookings SET cancelled_at = NOW() WHERE client_package_id = ${ana.cp}`;
  await sql`UPDATE client_packages SET credits_remaining = 10 WHERE id = ${ana.cp}`;
  await sql`UPDATE calendar_settings SET buffer_minutes = 15 WHERE workspace_id = ${wid}`;
  r = await book(ana, open, [at(tue(4), 600), at(tue(4), 660)]);
  assert(r.statusCode === 400 && /too close together/.test(r.body?.error || ''), `with a 15 minute gap, back to back is refused (${r.statusCode} ${r.body?.error})`);
  assert((await left(ana)) === 10 && (await live(ana)).length === 0, 'nothing used, nothing booked');
  r = await book(ana, open, [at(tue(4), 600), at(tue(4), 675)]);
  assert(r.statusCode === 200 && (await live(ana)).length === 2, 'leaving the gap is accepted');
  r = await book(ana, open, [at(tue(5), 600), at(tue(6), 600)]);
  assert(r.statusCode === 200 && (await live(ana)).length === 4 && (await left(ana)) === 6, 'the same time on different days is unaffected');
  await sql`UPDATE calendar_settings SET buffer_minutes = 0 WHERE workspace_id = ${wid}`;
  await sql`UPDATE bookings SET cancelled_at = NOW() WHERE client_package_id = ${ana.cp}`;
  await sql`UPDATE client_packages SET credits_remaining = 10 WHERE id = ${ana.cp}`;

  console.log('\n[4] two clients, one time, same moment');
  let doubles = 0, bothLost = 0, wrongCredits = 0, rounds = 0;
  for (let i = 0; i < 6; i++) {
    const day = tue(10 + i);
    // Ana asks for two times, Ben for one of them: if Ana loses, both of
    // hers must go and both sessions come back.
    // eslint-disable-next-line no-await-in-loop
    const [ra, rb] = await Promise.all([
      book(ana, open, [at(day, 540), at(day, 600)]),
      book(ben, open, [at(day, 600)]),
    ]);
    // eslint-disable-next-line no-await-in-loop
    const taken = (await sql`SELECT client_package_id FROM bookings WHERE workspace_id = ${wid} AND date = ${day} AND start_min = 600 AND cancelled_at IS NULL`).rows;
    rounds++;
    if (taken.length > 1) doubles++;
    if (ra.statusCode !== 200 && rb.statusCode !== 200) bothLost++;
    // eslint-disable-next-line no-await-in-loop
    for (const who of [ana, ben]) if ((10 - (await left(who))) !== (await live(who)).length) wrongCredits++;
    if (ra.statusCode !== 200) {
      // eslint-disable-next-line no-await-in-loop
      const hers = (await sql`SELECT 1 FROM bookings WHERE client_package_id = ${ana.cp} AND date = ${day} AND cancelled_at IS NULL`).rows.length;
      if (hers !== 0) wrongCredits++;
    }
  }
  assert(doubles === 0, `the time was never double-booked (${doubles} of ${rounds} rounds)`);
  assert(bothLost === 0, 'someone always got it');
  assert(wrongCredits === 0, 'sessions used always matches bookings held: a lost request gives every session back');
  await settle();

  console.log('\n[5] source');
  const src = fs.readFileSync(new URL('../api/me/packages/[id]/book.js', import.meta.url), 'utf8');
  assert(/losesBookingRace\(/.test(src) && /requestFieldsFor\(/.test(src) && /visibility === 'only_me'/.test(src), 'the portal endpoint uses the booking page\'s own helpers');

  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id IN (${owner}, ${ana.userId}, ${ben.userId})`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
