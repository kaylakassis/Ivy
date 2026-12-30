// A booking in someone's name is not that person.
//
// The public booking page matches a booking to a client record by the
// email that was TYPED. Anyone who knows a client's email could therefore
// (a) put their own phone number and text consent on that client's record,
// so the business's texts to the client went to them, and (b) book in the
// client's name and have a no-show or late-cancel fee, or a deposit at
// approval, land on the card the client had saved.
//
//   [1] a phone number and text consent are filled on an existing client
//       only from that client's own signed-in account; a new client from
//       a booking still gets the phone that was typed
//   [2] every public booking records whether it came from the client's
//       own signed-in account
//   [3] no-show on a booking made in a client's name by someone not signed
//       in: the saved card is not charged, a draft invoice is made, the
//       owner is told; "Charge fee" does not charge it either
//   [4] the client cancelling that booking late is not charged
//   [5] a deposit at approval for such a request goes out as a pay link
//   [6] unchanged: the client's own signed-in booking, an owner-made
//       booking, and a guest's own card entered for that booking
//
// Run: node --import ./tests/bootstrap.mjs ./tests/public-booking-typed-email.test.mjs
process.env.STRIPE_SECRET_KEY = 'sk_test_typed_email';
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import slugHandler from '../api/calendar/public/[slug].js';
import noShowHandler from '../api/calendar/bookings/no-show.js';
import chargeFeeHandler from '../api/calendar/bookings/charge-fee.js';
import ownerBookingHandler from '../api/calendar/bookings/[id].js';
import meBookingHandler from '../api/me/bookings/[id].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

// ── Stripe + mail, answered here ─────────────────────────────────────
const stripe = { calls: [], n: 0, sessions: new Map() };
const emails = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (/api\.resend\.com/.test(u)) {
    try { emails.push(JSON.parse(String(init.body))); } catch { emails.push({}); }
    return json({ id: `em_${emails.length}` });
  }
  if (/api\.stripe\.com/.test(u)) {
    const method = (init.method || 'GET').toUpperCase();
    const body = Object.fromEntries(new URLSearchParams(String(init.body || '')));
    stripe.calls.push({ url: u, method, body });
    const n = ++stripe.n;
    if (/\/v1\/payment_intents$/.test(u) && method === 'POST') return json({ id: `pi_te_${n}`, status: 'succeeded', amount: Number(body.amount), currency: body.currency });
    if (/\/v1\/checkout\/sessions$/.test(u) && method === 'POST') return json({ id: `cs_te_${n}`, url: `https://checkout.stripe.com/c/pay/cs_te_${n}`, mode: body.mode });
    const got = u.match(/\/v1\/checkout\/sessions\/([^?/]+)/);
    if (got && method === 'GET') return json(stripe.sessions.get(decodeURIComponent(got[1])) || { id: got[1], mode: 'setup', setup_intent: null });
    if (/\/v1\/customers\?/.test(u)) return json({ data: [] });
    if (/\/v1\/customers$/.test(u)) return json({ id: `cus_te_${n}` });
    return json({});
  }
  return json({});
};
const charges = () => stripe.calls.filter((c) => /\/v1\/payment_intents$/.test(c.url) && c.method === 'POST');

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
const HOST = 'www.joinivy.ai';
const S = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
const A = 11 + Math.floor(Math.random() * 200), B = 1 + Math.floor(Math.random() * 250);
let ipN = 0;
const req = ({ method = 'GET', cookie, query = {}, body = {} } = {}) => ({
  method, url: '/t', query, body,
  headers: {
    'content-type': 'application/json', origin: `https://${HOST}`, host: HOST,
    'x-forwarded-for': `${A}.${B}.${Math.floor(ipN / 250)}.${(ipN++ % 250) + 1}`, 'user-agent': 'Mozilla/5.0 Test',
    ...(cookie ? { cookie } : {}),
  },
});
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
const ALL_DAY = JSON.stringify(Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [{ start: 0, end: 1440 }]])));
const rnd = () => String(Math.floor(Math.random() * 1e7)).padStart(7, '0');

async function mkBiz() {
  const email = `te-owner-${S}@example.com`;
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', 'Olive Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, 'Typed Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const slug = `te-${S}`;
  await sql.query(
    `INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone, slot_minutes, min_notice_hours, max_advance_days, availability, request_hold_hours)
     VALUES ($1, 'Typed Studio', $2, 'UTC', 30, 0, 365, $3::jsonb, 24)
     ON CONFLICT (workspace_id) DO UPDATE SET slug = $2, biz_name = 'Typed Studio', timezone = 'UTC', slot_minutes = 30, min_notice_hours = 0, max_advance_days = 365, availability = $3::jsonb`,
    [wid, slug, ALL_DAY]);
  await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, currency)
    VALUES (${wid}, ${`acct_te_${S}`}, 'complete', 'USD')`;
  // No deposit; late cancel $40 inside 24h; no-show $30.
  const svc = (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes, visibility,
      cancellation_fee_amount, cancellation_window_hours, no_show_fee_amount)
    VALUES (${wid}, 'Cut', 60, 30, 'public', 40, 24, 30) RETURNING id`).rows[0].id;
  const svcReq = (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes, visibility, deposit_type, deposit_amount, require_approval)
    VALUES (${wid}, 'Consult', 100, 30, 'public', 'fixed', 20, TRUE) RETURNING id`).rows[0].id;
  return { userId: u, wid, slug, svc, svcReq, email, cookie: `ivy_session=${signSession(u)}` };
}
async function mkClient(biz, label, { card = true, phone = null } = {}) {
  const email = `te-${label}-${S}@example.com`;
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', ${`Casey ${label}`}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const pm = `pm_${label}_${S}`;
  const c = (await sql`INSERT INTO clients (workspace_id, name, email, phone, stage, user_id, stripe_customer_id, payment_method_id, payment_method_last4)
    VALUES (${biz.wid}, ${`Casey ${label}`}, ${email}, ${phone}, 'active', ${u},
      ${card ? `cus_${label}_${S}` : null}, ${card ? pm : null}, ${card ? '4242' : null}) RETURNING id`).rows[0].id;
  return { userId: u, clientId: c, email, pm, cookie: `ivy_session=${signSession(u)}` };
}
const clientRow = (id) => sql`SELECT * FROM clients WHERE id = ${id}`.then((r) => r.rows[0]);
const bk = (id) => sql`SELECT * FROM bookings WHERE id = ${id}`.then((r) => r.rows[0]);
// Every booking gets its own slot. hours: how far ahead (default days out).
let slotN = 0;
function slot(hours = null) {
  if (hours != null) {
    const t = new Date(Math.ceil((Date.now() + hours * 3600e3) / 1800e3) * 1800e3 + (slotN++) * 1800e3);
    const startMin = t.getUTCHours() * 60 + t.getUTCMinutes();
    return { date: t.toISOString().slice(0, 10), startMin, endMin: startMin + 30 };
  }
  const n = slotN++;
  return { date: new Date(Date.now() + 5 * 86400e3).toISOString().slice(0, 10), startMin: n * 30, endMin: n * 30 + 30 };
}
const book = (biz, body, cookie) => call(slugHandler, req({
  method: 'POST', query: { slug: biz.slug }, cookie,
  body: { serviceId: biz.svc, ...slot(), clientName: 'Somebody', ...body },
}));
// The appointment time has passed (a no-show is marked afterwards).
const happened = (id) => sql`UPDATE bookings SET date = CURRENT_DATE - 1 WHERE id = ${id}`;

async function main() {
  await ensureSchemaApplied();
  const biz = await mkBiz();
  let r, row, b;

  console.log('\n[1] phone and text consent on an existing client');
  const victim = await mkClient(biz, 'victim');          // a saved card, no phone yet
  const STRANGER = `+1737${rnd()}`;
  r = await book(biz, { clientName: 'Casey victim', clientEmail: victim.email, clientPhone: STRANGER, smsConsent: true });
  assert(r.statusCode === 201, `a booking with a client's typed email is still taken (${r.statusCode}: ${r.body?.error || 'ok'})`);
  const typedBooking = r.body?.booking?.id;
  row = await clientRow(victim.clientId);
  assert(row.phone === null, `the typed number is NOT put on the client's record (${row.phone})`);
  assert(row.sms_consent_at === null, 'and no text consent is recorded for them');
  b = await bk(typedBooking);
  assert(b?.client_id === victim.clientId && b.client_phone === STRANGER, 'the booking is theirs and keeps the number that was typed');

  const OWN = `+1512${rnd()}`;
  const blank = await mkClient(biz, 'blank', { card: false });
  r = await book(biz, { clientName: 'Casey blank', clientEmail: blank.email, clientPhone: OWN, smsConsent: true }, blank.cookie);
  row = await clientRow(blank.clientId);
  assert(r.statusCode === 201 && row.phone === OWN && row.sms_consent_at !== null, 'signed in as that client: the number and consent are filled');
  const blankBooking = r.body?.booking?.id;

  // Signed in as SOMEONE ELSE does not count.
  const other = await mkClient(biz, 'other', { card: false });
  r = await book(biz, { clientName: 'Casey other', clientEmail: other.email, clientPhone: STRANGER, smsConsent: true }, blank.cookie);
  row = await clientRow(other.clientId);
  assert(r.statusCode === 201 && row.phone === null && row.sms_consent_at === null, 'signed in as a different person: nothing is filled');

  const NEWBIE = `+1415${rnd()}`;
  const newEmail = `te-new-${S}@example.com`;
  r = await book(biz, { clientName: 'Nia New', clientEmail: newEmail, clientPhone: NEWBIE, smsConsent: true });
  row = (await sql`SELECT * FROM clients WHERE workspace_id = ${biz.wid} AND LOWER(email) = ${newEmail}`).rows[0];
  assert(r.statusCode === 201 && row?.phone === NEWBIE && row.sms_consent_at !== null, 'a brand new client from a booking keeps the phone and consent they typed');
  const guestBooking = r.body?.booking?.id;
  const guestClient = row?.id;

  console.log('\n[2] every public booking records who made it');
  assert((await bk(typedBooking)).booker_verified === false, 'typed email only: recorded as not signed in');
  assert((await bk(blankBooking)).booker_verified === true, 'the client\'s own signed-in account: recorded as theirs');
  assert((await bk(guestBooking)).booker_verified === false, 'a first-time guest: recorded as not signed in');

  console.log('\n[3] no-show on a booking made in a client\'s name');
  await happened(typedBooking);
  stripe.calls.length = 0; emails.length = 0;
  r = await call(noShowHandler, req({ method: 'POST', cookie: biz.cookie, body: { id: typedBooking } }));
  await settle();
  assert(r.statusCode === 200 && !!r.body?.booking, `the no-show is marked (${r.statusCode})`);
  assert(charges().length === 0, `the client's saved card is not charged (${charges().length} charge${charges().length === 1 ? '' : 's'})`);
  assert(r.body?.charged === false && /without signing in/.test(r.body?.chargeError || ''), `the owner is told why (${r.body?.chargeError})`);
  assert(!/[–—]/.test(r.body?.chargeError || ''), 'in plain words, no long dashes');
  b = await bk(typedBooking);
  const inv = b.fee_invoice_id ? (await sql`SELECT status, total FROM invoices WHERE id = ${b.fee_invoice_id}`).rows[0] : null;
  assert(inv?.status === 'draft' && Number(inv.total) === 30 && !!r.body?.feeInvoice, 'a draft invoice for the $30 fee is ready for the owner to send');
  assert(!b.fee_charged_kind && !(Number(b.fee_charged_amount) > 0), 'no fee is recorded as charged');
  const told = emails.find((m) => [].concat(m.to).includes(biz.email) && /did not go through|Could not charge/.test(`${m.subject} ${m.html}`));
  assert(!!told && !/once they update their card/.test(told.html || ''), 'the owner\'s email does not suggest charging the card again');
  r = await call(chargeFeeHandler, req({ method: 'POST', cookie: biz.cookie, body: { id: typedBooking, kind: 'no_show' } }));
  assert(r.statusCode === 402 && charges().length === 0, `"Charge fee" on that booking does not charge the card either (${r.statusCode})`);
  r = await call(chargeFeeHandler, req({ method: 'POST', cookie: biz.cookie, body: { id: typedBooking, kind: 'no_show', amount: 500 } }));
  assert(r.statusCode === 402 && charges().length === 0, `nor with an amount typed in (${r.statusCode})`);

  console.log('\n[4] the client cancels a booking someone else made in their name');
  const victim2 = await mkClient(biz, 'victim2');
  r = await book(biz, { ...slot(3), clientName: 'Casey victim2', clientEmail: victim2.email });
  const soon = r.body?.booking?.id;
  assert(r.statusCode === 201 && !r.body.cardSetupUrl, `booked three hours out, inside the 24 hour window (${r.statusCode})`);
  stripe.calls.length = 0;
  r = await call(meBookingHandler, req({ method: 'DELETE', cookie: victim2.cookie, query: { id: soon } }));
  await settle();
  b = await bk(soon);
  assert(r.statusCode === 200 && !!b.cancelled_at, `they can cancel it from their account (${r.statusCode})`);
  assert(charges().length === 0 && !(Number(b.fee_charged_amount) > 0), 'and the $40 late fee does not go on their card');

  console.log('\n[5] deposit at approval for a request made in a client\'s name');
  const victim3 = await mkClient(biz, 'victim3');
  r = await book(biz, { serviceId: biz.svcReq, clientName: 'Casey victim3', clientEmail: victim3.email });
  const reqId = r.body?.booking?.id;
  assert(r.statusCode === 201 && (await bk(reqId))?.requested_at, `the request is taken (${r.statusCode}: ${r.body?.error || 'ok'})`);
  stripe.calls.length = 0;
  r = await call(ownerBookingHandler, req({ method: 'PATCH', cookie: biz.cookie, query: { id: reqId }, body: { decideRequest: 'approve' } }));
  await settle();
  b = await bk(reqId);
  assert(r.statusCode === 200 && b.request_decision === 'approved', `the owner can approve it (${r.statusCode})`);
  assert(charges().length === 0 && !b.deposit_paid_at, 'the $20 deposit is not taken from the saved card');
  assert(stripe.calls.some((c) => /\/v1\/checkout\/sessions$/.test(c.url) && c.method === 'POST' && c.body.mode === 'payment'), 'a pay link is made for it instead');

  console.log('\n[6] unchanged: the cases where the card is the booker\'s');
  // (a) the client's own signed-in booking
  const regular = await mkClient(biz, 'regular');
  r = await book(biz, { clientName: 'Casey regular', clientEmail: regular.email }, regular.cookie);
  const own = r.body?.booking?.id;
  await happened(own);
  stripe.calls.length = 0;
  r = await call(noShowHandler, req({ method: 'POST', cookie: biz.cookie, body: { id: own } }));
  assert(r.statusCode === 200 && r.body.charged === true && r.body.chargeAmount === 30 && charges().length === 1 && charges()[0].body.payment_method === regular.pm, 'booked from the client\'s own account: the $30 no-show fee is charged');
  // (b) a booking the owner put in the calendar
  const walkin = await mkClient(biz, 'walkin');
  const ob = (await sql`INSERT INTO bookings (workspace_id, service_id, client_id, client_name, client_email, date, start_min, end_min, booking_total)
    VALUES (${biz.wid}, ${biz.svc}, ${walkin.clientId}, 'Casey walkin', ${walkin.email}, CURRENT_DATE - 1, 600, 630, 60) RETURNING id`).rows[0].id;
  stripe.calls.length = 0;
  r = await call(noShowHandler, req({ method: 'POST', cookie: biz.cookie, body: { id: ob } }));
  assert(r.statusCode === 200 && r.body.charged === true && charges().length === 1, 'a booking the owner made: charged as before');
  // (c) a guest who saved a card on the page their own booking opened
  b = await bk(guestBooking);
  assert(/^cs_te_/.test(b.card_setup_session || ''), `the "save a card" page a guest booking opens is remembered on the booking (${b.card_setup_session})`);
  await sql`UPDATE clients SET stripe_customer_id = ${`cus_guest_${S}`}, payment_method_id = ${`pm_guest_${S}`}, payment_method_last4 = '1111' WHERE id = ${guestClient}`;
  stripe.sessions.set(b.card_setup_session, { id: b.card_setup_session, mode: 'setup', setup_intent: { id: 'seti_1', payment_method: `pm_guest_${S}` } });
  await happened(guestBooking);
  stripe.calls.length = 0;
  r = await call(noShowHandler, req({ method: 'POST', cookie: biz.cookie, body: { id: guestBooking } }));
  assert(r.statusCode === 200 && r.body.charged === true && charges().length === 1 && charges()[0].body.payment_method === `pm_guest_${S}`, 'a guest who entered a card for this booking is charged the fee on it');
  // (d) the same guest's NEXT typed-email booking: the card on file was
  //     not entered for it.
  r = await book(biz, { clientName: 'Nia New', clientEmail: newEmail });
  const second = r.body?.booking?.id;
  assert(r.statusCode === 201 && !r.body.cardSetupUrl && !(await bk(second)).card_setup_session, 'a later typed-email booking opens no card page (a card is already on file)');
  await happened(second);
  stripe.calls.length = 0;
  r = await call(noShowHandler, req({ method: 'POST', cookie: biz.cookie, body: { id: second } }));
  assert(r.statusCode === 200 && r.body.charged === false && charges().length === 0 && !!r.body.feeInvoice, 'and its fee becomes a draft invoice, not a charge');

  await settle();
  await sql`DELETE FROM workspaces WHERE id = ${biz.wid}`;
  await sql`DELETE FROM users WHERE email LIKE ${`te-%-${S}@example.com`}`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); console.log(`\nFAIL: ${pass} passed, ${fail + 1} failed`); process.exit(1); });
