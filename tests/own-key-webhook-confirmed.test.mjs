// A business on its OWN Stripe keys cannot make things happen by signing
// its own events.
//
// That business typed in the webhook signing secret itself, so it can sign
// any event and post it to its own webhook address. A made-up "checkout
// paid" event for a gift card used to email a gift card from Ivy, with the
// sender's own wording, to any address, as often as it was sent, and none
// of it counted against the daily email allowance.
//
// Now the webhook reads the session or payment back from Stripe with the
// stored key and fulfils from Stripe's copy. Stripe is answered here with
// outbound.answer, from a small set of sessions "Stripe really has".
//
//   [1] a signed event for a session Stripe does not have: nothing happens
//   [2] the event lies about a session Stripe does have (says paid, another
//       recipient, a bigger amount): Stripe's copy wins
//   [3] a real paid gift card session: issued once, counted against the
//       daily allowance; a second event for it issues nothing
//   [4] over the daily allowance: nothing is issued, the event is asked for
//       again later, and it is not recorded as a webhook fault
//   [5] a made-up "payment succeeded" for an invoice does not mark it paid;
//       a real one does
//   [6] a live deployment does not act on test mode payments, and refuses
//       a test key at connect
//   [7] Stripe cannot be asked right now: 5xx, so the event comes again
//   [8] the platform (Connect) webhook is unchanged: it issues from the
//       event and does not count the email
//
// Run: node --import ./tests/bootstrap.mjs ./tests/own-key-webhook-confirmed.test.mjs
import crypto from 'node:crypto';
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.STRIPE_SECRET_KEY = 'sk_test_platform_okw';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_platform_okw';
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { encrypt } from '../api/_lib/secrets.js';
import { DEFAULT_EMAIL_CAP_PER_DAY } from '../api/_lib/usageCounters.js';
import { outbound } from './_lib/outbound.mjs';
import ownWebhook from '../api/webhooks/stripe/[workspaceId].js';
import platformWebhook from '../api/webhooks/stripe-platform.js';
import connectHandler from '../api/finance/stripe-connect.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

// What Stripe "really has" for this business's own key.
const OWN_KEY = 'sk_live_okw_owner_key';
const stripeHas = new Map();           // id -> object
let stripeDown = false;
const asked = [];
outbound.answer('api.stripe.com', (url, init) => {
  const auth = String(init.headers?.Authorization || '');
  asked.push({ path: url.pathname, auth });
  if (url.pathname === '/v1/account') return { body: { id: 'acct_okw', email: 'owner@example.com' } };
  if (stripeDown) return { status: 503, body: { error: { message: 'Stripe is unavailable' } } };
  const m = url.pathname.match(/^\/v1\/(checkout\/sessions|payment_intents)\/([^/]+)$/);
  if (m) {
    const o = auth === `Bearer ${OWN_KEY}` ? stripeHas.get(decodeURIComponent(m[2])) : null;
    if (o) return { body: o };
    return { status: 404, body: { error: { code: 'resource_missing', message: `No such object: '${m[2]}'` } } };
  }
  return { body: {} };
});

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
const OWN_SECRET = 'whsec_the_owner_chose_this';
let evtN = 0;
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
function signed(event, secret) {
  const payload = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex');
  return { payload, headers: { 'stripe-signature': `t=${ts},v1=${sig}`, 'content-type': 'application/json' } };
}
// The business signs and posts whatever it likes to its own webhook.
async function post(wid, type, object, { livemode = true } = {}) {
  const { payload, headers } = signed({ id: `evt_okw_${S}_${++evtN}`, type, livemode, data: { object } }, OWN_SECRET);
  const res = mkRes();
  await ownWebhook({ method: 'POST', url: `/api/webhooks/stripe/${wid}`, query: { workspaceId: wid }, body: payload, headers }, res);
  return res;
}
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

async function run() {
  await ensureSchemaApplied();
  const mkBiz = async (label, fs) => {
    const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${`okw-${label}-${S}@example.com`}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
      VALUES (${uid}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
    await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, ${`${label} Studio`}, ${`okw-${label}-${S}`})`;
    await fs(wid);
    return { uid, wid };
  };
  const own = await mkBiz('own', (wid) => sql`INSERT INTO finance_settings (workspace_id, stripe_secret_encrypted, stripe_webhook_secret_encrypted, currency)
    VALUES (${wid}, ${encrypt(OWN_KEY)}, ${encrypt(OWN_SECRET)}, 'USD')`);
  const cards = async (wid) => (await sql`SELECT original_amount_cents, recipient_email, stripe_payment_intent FROM gift_cards WHERE workspace_id = ${wid} ORDER BY created_at`).rows;
  const emailsTo = (addr) => outbound.emails.filter((m) => m.to.includes(addr));
  const used = async (wid) => (await sql`SELECT count FROM daily_usage_counters WHERE workspace_id = ${wid} AND counter_key = 'email' AND day = ${new Date().toISOString().slice(0, 10)}::date`).rows[0]?.count || 0;
  const failures = async () => (await sql`SELECT COUNT(*)::int AS n FROM webhook_failures WHERE created_at > NOW() - INTERVAL '5 minutes' AND source = 'stripe'`).rows[0].n;
  const gift = (id, to, extra = {}) => ({
    id, object: 'checkout.session', mode: 'payment', status: 'complete', payment_status: 'paid', livemode: true,
    amount_total: 5000, currency: 'usd', payment_intent: `pi_${id}`,
    metadata: { purpose: 'gift_card', workspace_id: own.wid, amount_cents: '5000', sender_name: 'Sam Sender', sender_email: `okw-buyer-${S}@example.com`,
      recipient_name: 'Riley', recipient_email: to, gift_message: 'Enjoy' },
    ...extra,
  });

  console.log('\n[1] a signed event for a session Stripe does not have');
  const stranger = `okw-stranger-${S}@example.com`;
  let r;
  for (let i = 0; i < 3; i++) r = await post(own.wid, 'checkout.session.completed', gift(`cs_made_up_${S}_${i}`, stranger));
  assert(r.statusCode === 200 && r.body?.ignored === 'not confirmed by Stripe', `answered 200 and ignored (${r.statusCode} ${JSON.stringify(r.body)})`);
  assert(emailsTo(stranger).length === 0, `no gift card email reached the stranger (${emailsTo(stranger).length})`);
  assert((await cards(own.wid)).length === 0, 'no gift card exists');
  assert(asked.some((c) => /checkout\/sessions\/cs_made_up/.test(c.path) && c.auth === `Bearer ${OWN_KEY}`), 'Stripe was asked, with the business\'s stored key');
  r = await post(own.wid, 'checkout.session.async_payment_succeeded', gift(`cs_made_up_async_${S}`, stranger));
  assert(r.body?.ignored === 'not confirmed by Stripe' && emailsTo(stranger).length === 0, 'the same for a made-up "bank payment settled" event');

  console.log('\n[2] the event lies about a session Stripe does have');
  const realUnpaid = `cs_real_unpaid_${S}`;
  stripeHas.set(realUnpaid, gift(realUnpaid, `okw-real-${S}@example.com`, { payment_status: 'unpaid', status: 'open' }));
  r = await post(own.wid, 'checkout.session.completed', gift(realUnpaid, stranger));
  assert(emailsTo(stranger).length === 0 && (await cards(own.wid)).length === 0, `a session Stripe says is unpaid issues nothing (${JSON.stringify(r.body)})`);
  const real = `cs_real_${S}`;
  const friend = `okw-friend-${S}@example.com`;
  stripeHas.set(real, gift(real, friend));
  const before = await used(own.wid);

  console.log('\n[3] a real paid gift card session');
  // The event claims another recipient and ten times the amount.
  r = await post(own.wid, 'checkout.session.completed', gift(real, stranger, { amount_total: 50000, metadata: { ...gift(real, stranger).metadata, amount_cents: '50000' } }));
  await settle();
  let list = await cards(own.wid);
  assert(r.statusCode === 200 && r.body?.marked === 'gift-card-issued' && list.length === 1, `issued (${r.statusCode} ${JSON.stringify(r.body)})`);
  assert(list[0]?.recipient_email === friend && Number(list[0]?.original_amount_cents) === 5000, `for the recipient and amount Stripe holds, not the event's (${list[0]?.recipient_email}, ${list[0]?.original_amount_cents})`);
  assert(emailsTo(friend).length === 1 && emailsTo(stranger).length === 0, 'one email, to the real recipient');
  assert((await used(own.wid)) > before, `it counted against the daily email allowance (${before} -> ${await used(own.wid)})`);
  r = await post(own.wid, 'checkout.session.completed', gift(real, friend));
  assert((await cards(own.wid)).length === 1 && emailsTo(friend).length === 1, `a second event for the same payment issues nothing (${JSON.stringify(r.body)})`);
  const noPi = `cs_no_payment_${S}`;
  stripeHas.set(noPi, gift(noPi, stranger, { payment_intent: null }));
  r = await post(own.wid, 'checkout.session.completed', gift(noPi, stranger));
  assert(r.body?.ignored === 'not confirmed by Stripe' && emailsTo(stranger).length === 0, 'a "paid" session with no payment behind it is not acted on');

  console.log('\n[4] over the daily email allowance');
  const today = new Date().toISOString().slice(0, 10);
  await sql`INSERT INTO daily_usage_counters (workspace_id, counter_key, day, count) VALUES (${own.wid}, 'email', ${today}::date, ${DEFAULT_EMAIL_CAP_PER_DAY})
    ON CONFLICT (workspace_id, counter_key, day) DO UPDATE SET count = ${DEFAULT_EMAIL_CAP_PER_DAY}`;
  const over = `cs_real_over_${S}`;
  const late = `okw-late-${S}@example.com`;
  stripeHas.set(over, gift(over, late));
  const failuresBefore = await failures();
  const overEvent = { id: `evt_okw_${S}_over`, type: 'checkout.session.completed', livemode: true, data: { object: gift(over, late) } };
  const send = async () => { const { payload, headers } = signed(overEvent, OWN_SECRET); const res = mkRes(); await ownWebhook({ method: 'POST', url: '/t', query: { workspaceId: own.wid }, body: payload, headers }, res); return res; };
  r = await send();
  assert(r.statusCode === 503, `answered "later" (${r.statusCode} ${JSON.stringify(r.body)})`);
  assert(emailsTo(late).length === 0 && (await cards(own.wid)).length === 1, 'nothing issued, nothing sent');
  assert((await failures()) === failuresBefore, 'not recorded as a webhook fault');
  // The next day the same event is sent again and goes through.
  await sql`UPDATE daily_usage_counters SET count = 0 WHERE workspace_id = ${own.wid} AND counter_key = 'email' AND day = ${today}::date`;
  r = await send();
  await settle();
  assert(r.statusCode === 200 && r.body?.marked === 'gift-card-issued' && emailsTo(late).length === 1, `once the allowance resets the same event issues the card (${r.statusCode} ${JSON.stringify(r.body)})`);

  console.log('\n[5] "payment succeeded" for an invoice');
  const invId = (await sql`INSERT INTO invoices (workspace_id, client_name, client_email, number, status, items, tax_rate, discount, sent_at)
    VALUES (${own.wid}, 'Casey Client', ${`okw-client-${S}@example.com`}, ${`INV-OKW-${S}`}, 'sent', ${JSON.stringify([{ id: 'li1', description: 'Session', quantity: 1, rate: 80 }])}::jsonb, 0, 0, NOW()) RETURNING id`).rows[0].id;
  const invStatus = async () => (await sql`SELECT status, paid_amount FROM invoices WHERE id = ${invId}`).rows[0];
  const pi = (id, extra = {}) => ({ id, object: 'payment_intent', status: 'succeeded', livemode: true, amount: 8000, amount_received: 8000, currency: 'usd',
    payment_method_types: ['card'], metadata: { invoice_id: invId, workspace_id: own.wid }, ...extra });
  r = await post(own.wid, 'payment_intent.succeeded', pi(`pi_made_up_${S}`));
  assert(r.body?.ignored === 'not confirmed by Stripe' && (await invStatus()).status === 'sent', `a made-up one leaves the invoice unpaid (${JSON.stringify(r.body)})`);
  stripeHas.set(`pi_pending_${S}`, pi(`pi_pending_${S}`, { status: 'requires_payment_method', amount_received: 0 }));
  r = await post(own.wid, 'payment_intent.succeeded', pi(`pi_pending_${S}`));
  assert((await invStatus()).status === 'sent', 'a payment Stripe says has not succeeded leaves it unpaid');
  stripeHas.set(`pi_real_${S}`, pi(`pi_real_${S}`));
  r = await post(own.wid, 'payment_intent.succeeded', pi(`pi_real_${S}`));
  const paid = await invStatus();
  assert(r.statusCode === 200 && paid.status === 'paid' && Number(paid.paid_amount) === 80, `a real one marks it paid (${r.statusCode} ${JSON.stringify(r.body)})`);
  await settle();

  console.log('\n[6] a live deployment and test mode');
  const testSession = `cs_test_mode_${S}`;
  const testTo = `okw-testmode-${S}@example.com`;
  stripeHas.set(testSession, gift(testSession, testTo, { livemode: false }));
  const envBefore = { VERCEL_ENV: process.env.VERCEL_ENV, STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY };
  process.env.VERCEL_ENV = 'production';
  process.env.STRIPE_SECRET_KEY = 'sk_live_platform_okw';
  r = await post(own.wid, 'checkout.session.completed', gift(testSession, testTo, { livemode: false }), { livemode: false });
  assert(r.body?.ignored === 'not confirmed by Stripe' && emailsTo(testTo).length === 0, `a test mode payment is not acted on (${JSON.stringify(r.body)})`);
  r = await post(own.wid, 'checkout.session.completed', gift(testSession, testTo), { livemode: true });
  assert(r.body?.ignored === 'not confirmed by Stripe' && emailsTo(testTo).length === 0, 'nor when the event claims to be live and Stripe says the payment is test mode');
  const cookie = `ivy_session=${signSession(own.uid)}`;
  const connect = async (secretKey) => { const res = mkRes(); await connectHandler({ method: 'POST', url: '/t', query: {}, body: { secretKey, webhookSecret: 'whsec_x' },
    headers: { cookie, host: 'www.joinivy.ai', origin: 'https://www.joinivy.ai', 'content-type': 'application/json' } }, res); return res; };
  const storedKey = async () => (await sql`SELECT stripe_secret_encrypted FROM finance_settings WHERE workspace_id = ${own.wid}`).rows[0].stripe_secret_encrypted;
  const keyBefore = await storedKey();
  r = await connect('sk_test_someone');
  assert(r.statusCode === 400 && /test key/.test(r.body?.error || '') && !/[—–]/.test(r.body?.error || ''), `a test key is refused at connect, in plain words (${r.statusCode} ${r.body?.error})`);
  assert(!!keyBefore && (await storedKey()) === keyBefore, 'the stored key was left alone');
  process.env.VERCEL_ENV = envBefore.VERCEL_ENV ?? '';
  if (envBefore.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  process.env.STRIPE_SECRET_KEY = envBefore.STRIPE_SECRET_KEY;
  // Anywhere that is not a live deployment, test mode is the normal case.
  r = await post(own.wid, 'checkout.session.completed', gift(testSession, testTo, { livemode: false }), { livemode: false });
  await settle();
  assert(r.body?.marked === 'gift-card-issued' && emailsTo(testTo).length === 1, `off production a test mode payment still works (${JSON.stringify(r.body)})`);

  console.log('\n[7] Stripe cannot be asked right now');
  const outage = `cs_real_outage_${S}`;
  const outageTo = `okw-outage-${S}@example.com`;
  stripeHas.set(outage, gift(outage, outageTo));
  stripeDown = true;
  const outageEvent = { id: `evt_okw_${S}_outage`, type: 'checkout.session.completed', livemode: true, data: { object: gift(outage, outageTo) } };
  const sendOutage = async () => { const { payload, headers } = signed(outageEvent, OWN_SECRET); const res = mkRes(); await ownWebhook({ method: 'POST', url: '/t', query: { workspaceId: own.wid }, body: payload, headers }, res); return res; };
  r = await sendOutage();
  assert(r.statusCode >= 500 && emailsTo(outageTo).length === 0, `5xx, nothing issued (${r.statusCode})`);
  stripeDown = false;
  r = await sendOutage();
  await settle();
  assert(r.statusCode === 200 && r.body?.marked === 'gift-card-issued' && emailsTo(outageTo).length === 1, `the retry goes through (${r.statusCode} ${JSON.stringify(r.body)})`);

  // The stored key cannot be read just now (here: it does not decrypt).
  // That is a fault on Ivy's side, so the event must come again; answering
  // "ignored" would lose a payment that may be real.
  const unreadable = `cs_real_unreadable_${S}`;
  const unreadableTo = `okw-unreadable-${S}@example.com`;
  stripeHas.set(unreadable, gift(unreadable, unreadableTo));
  const goodKey = await storedKey();
  await sql`UPDATE finance_settings SET stripe_secret_encrypted = 'not-a-real-ciphertext' WHERE workspace_id = ${own.wid}`;
  const unreadableEvent = { id: `evt_okw_${S}_unreadable`, type: 'checkout.session.completed', livemode: true, data: { object: gift(unreadable, unreadableTo) } };
  const sendUnreadable = async () => { const { payload, headers } = signed(unreadableEvent, OWN_SECRET); const res = mkRes(); await ownWebhook({ method: 'POST', url: '/t', query: { workspaceId: own.wid }, body: payload, headers }, res); return res; };
  r = await sendUnreadable();
  assert(r.statusCode >= 500 && emailsTo(unreadableTo).length === 0, `stored key unreadable: 5xx, not "ignored" (${r.statusCode} ${JSON.stringify(r.body)})`);
  await sql`UPDATE finance_settings SET stripe_secret_encrypted = ${goodKey} WHERE workspace_id = ${own.wid}`;
  r = await sendUnreadable();
  await settle();
  assert(r.statusCode === 200 && r.body?.marked === 'gift-card-issued' && emailsTo(unreadableTo).length === 1, `and the retry goes through once it can be read (${r.statusCode} ${JSON.stringify(r.body)})`);

  console.log('\n[8] the platform (Connect) webhook is unchanged');
  const acct = `acct_okw_${S}`;
  const conn = await mkBiz('connect', (wid) => sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, payment_provider, currency)
    VALUES (${wid}, ${acct}, 'complete', 'stripe', 'USD')`);
  const connTo = `okw-connect-${S}@example.com`;
  const askedBefore = asked.filter((c) => /checkout\/sessions\//.test(c.path)).length;
  const usedBefore = await used(conn.wid);
  const connSession = { ...gift(`cs_connect_${S}`, connTo), metadata: { ...gift('x', connTo).metadata, workspace_id: conn.wid } };
  const { payload, headers } = signed({ id: `evt_okw_${S}_conn`, type: 'checkout.session.completed', account: acct, livemode: true, data: { object: connSession } }, process.env.STRIPE_WEBHOOK_SECRET);
  r = mkRes();
  await platformWebhook({ method: 'POST', url: '/api/webhooks/stripe-platform', body: payload, headers }, r);
  await settle();
  assert(r.statusCode === 200 && (await cards(conn.wid)).length === 1 && emailsTo(connTo).length === 1, `issues the card from the event (${r.statusCode} ${JSON.stringify(r.body)})`);
  assert(asked.filter((c) => /checkout\/sessions\//.test(c.path)).length === askedBefore, 'without reading the session back');
  assert((await used(conn.wid)) === usedBefore, 'and the gift card email is not counted there');

  await sql`DELETE FROM workspaces WHERE id IN (${own.wid}, ${conn.wid})`;
  await sql`DELETE FROM users WHERE id IN (${own.uid}, ${conn.uid})`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
