// A public checkout nobody pays for does not leave a lead behind.
//
// The four public checkouts (packages, memberships, programs, the shop)
// make a client record from a typed name and email BEFORE any payment, so
// the payment can be tied to it. A script could fill a business's client
// list with made-up leads, each of which then showed up as "a lead waiting
// on a reply".
//
//   [1] a record made by a checkout is marked as not paid for yet; the
//       same email reuses the same record
//   [2] one network can start only a few NEW records an hour; returning
//       buyers are not affected; the shop still takes the order, just
//       without a new record
//   [3] a business that already has many unpaid records: one new record a
//       day per network there, other businesses unaffected
//   [4] the "leads waiting on a reply" prompts leave unpaid records out
//   [5] a completed checkout takes the mark off (both payment webhooks)
//   [6] the nightly clean-up removes unpaid records after five days,
//       and only the ones nothing is attached to
//
// Run: node --import ./tests/bootstrap.mjs ./tests/public-checkout-unpaid-clients.test.mjs
import crypto from 'node:crypto';

process.env.STRIPE_SECRET_KEY = 'sk_test_unpaid_clients';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_unpaid_clients';
process.env.APP_URL ||= 'https://www.joinivy.ai';
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.CRON_SECRET ||= 'test-cron';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { encrypt } from '../api/_lib/secrets.js';
import membershipCheckout from '../api/memberships/checkout.js';
import packageCheckout from '../api/packages/checkout.js';
import programCheckout from '../api/programs/checkout.js';
import shopCheckout from '../api/site/[handle]/checkout.js';
import platformWebhook from '../api/webhooks/stripe-platform.js';
import legacyWebhook from '../api/webhooks/stripe/[workspaceId].js';
import dbPrune from '../api/cron/db-prune.js';
import { detectSuggestions } from '../api/_lib/ivyAgent.js';
import { clientAttention } from '../api/_lib/clientAttention.js';
import { computeSignals } from '../api/_lib/accountability.js';

// A business on its own keys: the webhook reads the session back from
// Stripe before acting on it (tests/_lib/stripeHas.mjs).
const { stripeHas, stripeHeld } = await import('./_lib/stripeHas.mjs');

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
const S = `${Date.now()}${Math.floor(Math.random() * 1000)}`;

// ── payment provider + mail, answered here ───────────────────────────
const calls = []; const emails = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
let seq = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url); const method = (init.method || 'GET').toUpperCase();
  if (/api\.resend\.com/.test(u)) { try { emails.push(JSON.parse(String(init.body))); } catch { /* ignore */ } return json({ id: `em_${++seq}` }); }
  const body = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {};
  calls.push({ url: u, method, body });
  { const held = stripeHeld(u, method); if (held) return json(held); }
  if (/\/v1\/customers\?/.test(u) && method === 'GET') return json({ data: [] });
  if (/\/v1\/customers$/.test(u) && method === 'POST') return json({ id: `cus_uc_${++seq}`, email: body.email });
  if (/\/v1\/checkout\/sessions$/.test(u) && method === 'POST') return json({ id: `cs_uc_${++seq}`, url: `https://checkout.stripe.com/c/${seq}` });
  return json({});
};

function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s ?? this.body; return this; },
    writeHead(c) { this.statusCode = c; return this; },
  };
}
const HOST = 'www.joinivy.ai';
// A fresh address range per run, so earlier runs' counters do not matter.
const A = 11 + Math.floor(Math.random() * 200), B = 1 + Math.floor(Math.random() * 250);
let ipN = 0;
const freshIp = () => { ipN += 1; return `${A}.${B}.${Math.floor(ipN / 250)}.${(ipN % 250) + 1}`; };
const post = (body, ip, query = {}) => ({
  method: 'POST', url: '/t', query, body,
  headers: { 'content-type': 'application/json', host: HOST, origin: `https://${HOST}`, 'x-forwarded-for': ip || freshIp(), 'user-agent': 'test' },
});
async function call(handler, r) { const res = mkRes(); res.req = r; await handler(r, res); return res; }
let evtN = 0;
function sign(payload, secret) {
  const ts = Math.floor(Date.now() / 1000);
  return `t=${ts},v1=${crypto.createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex')}`;
}
async function fire(type, object, acct) {
  const payload = JSON.stringify({ id: `evt_uc_${S}_${++evtN}`, type, account: acct, data: { object } });
  return call(platformWebhook, { method: 'POST', url: '/api/webhooks/stripe-platform', body: payload, headers: { 'stripe-signature': sign(payload, process.env.STRIPE_WEBHOOK_SECRET), 'content-type': 'application/json' } });
}
async function fireLegacy(type, object, workspaceId, secret) {
  const payload = JSON.stringify({ id: `evt_ucl_${S}_${++evtN}`, type, data: { object } });
  return call(legacyWebhook, { method: 'POST', url: `/api/webhooks/stripe/${workspaceId}`, query: { workspaceId }, body: payload, headers: { 'stripe-signature': sign(payload, secret), 'content-type': 'application/json' } });
}

async function mkBiz(label, { legacySecret = null } = {}) {
  const ownerEmail = `uc-${label}-${S}@example.com`;
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${ownerEmail}, 'x', ${`${label} Owner`}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const slug = `uc-${label}-${S}`;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, ${`${label} Studio`}, ${slug})
    ON CONFLICT (workspace_id) DO UPDATE SET biz_name = ${`${label} Studio`}, slug = ${slug}`;
  const acct = `acct_uc_${label}_${S}`;
  if (legacySecret) {
    await sql`INSERT INTO finance_settings (workspace_id, stripe_secret_encrypted, stripe_webhook_secret_encrypted, currency)
      VALUES (${wid}, ${encrypt('sk_test_uc_legacy')}, ${encrypt(legacySecret)}, 'USD')`;
  } else {
    await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, currency)
      VALUES (${wid}, ${acct}, 'complete', 'USD')`;
  }
  const tier = (await sql`INSERT INTO memberships (workspace_id, name, price_cents, interval, stripe_price_id)
    VALUES (${wid}, 'Monthly Member', 4900, 'month', ${`price_uc_${label}_${S}`}) RETURNING id`).rows[0];
  const pkg = (await sql`INSERT INTO packages (workspace_id, name, session_count, price, active, visibility)
    VALUES (${wid}, 'Ten Pack', 10, 450, TRUE, 'public') RETURNING id`).rows[0];
  const program = (await sql`INSERT INTO programs (workspace_id, title, price_cents, billing, status)
    VALUES (${wid}, 'Eight Week Plan', 29900, 'one_time', 'published') RETURNING id`).rows[0];
  const handle = `uc-${label}-${S}`;
  await sql`INSERT INTO websites (workspace_id, handle, published_at) VALUES (${wid}, ${handle}, NOW())`;
  const product = (await sql`INSERT INTO products (workspace_id, name, price, track_stock, stock_qty, active)
    VALUES (${wid}, 'Candle', 24, TRUE, 500, TRUE) RETURNING id`).rows[0];
  return { uid, wid, slug, acct, tier, pkg, program, handle, product, ownerEmail };
}
const em = (t) => `uc-buyer-${t}-${S}@example.com`;
const clientByEmail = (wid, e) => sql`SELECT * FROM clients WHERE workspace_id = ${wid} AND LOWER(email) = ${e.toLowerCase()}`.then((r) => r.rows);
const buyPackage = (biz, who, ip) => call(packageCheckout, post({ slug: biz.slug, packageId: biz.pkg.id, name: `Buyer ${who}`, email: em(who) }, ip));
const buyMembership = (biz, who, ip) => call(membershipCheckout, post({ slug: biz.slug, membershipId: biz.tier.id, name: `Buyer ${who}`, email: em(who) }, ip));
const buyProgram = (biz, who, ip) => call(programCheckout, post({ programId: biz.program.id, name: `Buyer ${who}`, email: em(who) }, ip));
const buyShop = (biz, who, ip) => call(shopCheckout, post({ items: [{ productId: biz.product.id, qty: 1 }], customer: { name: `Buyer ${who}`, email: em(who) } }, ip, { handle: biz.handle }));
const prune = () => call(dbPrune, { method: 'POST', url: '/api/cron/db-prune', headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });

async function main() {
  await ensureSchemaApplied();
  const biz = await mkBiz('a');
  const other = await mkBiz('b');
  const legacy = await mkBiz('c', { legacySecret: 'whsec_uc_legacy' });
  let r, rows;

  console.log('\n[1] a record made by a checkout is marked as not paid for yet');
  const made = {};
  for (const [kind, buy] of [['package', buyPackage], ['membership', buyMembership], ['program', buyProgram], ['shop', buyShop]]) {
    r = await buy(biz, kind);
    rows = await clientByEmail(biz.wid, em(kind));
    assert(r.statusCode === 200 && !!r.body?.url, `${kind}: the checkout opens (${r.statusCode}: ${r.body?.error || 'ok'})`);
    assert(rows.length === 1 && rows[0].checkout_pending_at !== null, `${kind}: its new client record is marked unpaid`);
    made[kind] = rows[0]?.id;
  }
  r = await call(membershipCheckout, post({ slug: biz.slug, membershipId: biz.tier.id, name: 'Buyer package', email: em('package').toUpperCase() }));
  rows = await clientByEmail(biz.wid, em('package'));
  assert(r.statusCode === 200 && rows.length === 1 && rows[0].id === made.package, 'the same email on another checkout, in capitals, reuses the one record');
  await settle();
  assert(emails.length === 0, 'opening a checkout emails nobody');
  assert((await sql`SELECT COUNT(*)::int AS n FROM notifications WHERE workspace_id = ${biz.wid}`).rows[0].n === 0, 'and the owner gets no "new client" notice for it');

  console.log('\n[2] one network starts only a few new records an hour');
  const net = freshIp();
  const codes = [];
  codes.push((await buyPackage(biz, 'n1', net)).statusCode);
  codes.push((await buyPackage(biz, 'n2', net)).statusCode);
  codes.push((await buyMembership(biz, 'n3', net)).statusCode);
  codes.push((await buyMembership(other, 'n4', net)).statusCode);
  codes.push((await buyProgram(biz, 'n5', net)).statusCode);
  assert(codes.every((c) => c === 200), `five different new buyers from one connection in an hour are fine (${codes.join(', ')})`);
  r = await buyProgram(biz, 'n6', net);
  assert(r.statusCode === 429 && (await clientByEmail(biz.wid, em('n6'))).length === 0, `the sixth is asked to wait and no record is made (${r.statusCode})`);
  assert(/Too many checkouts/.test(r.body?.error || '') && !/[–—]/.test(r.body?.error || '') && Number(r.headers['retry-after']) > 0, `with a plain message and a time to come back (${r.body?.error})`);
  r = await buyPackage(other, 'n7', net);
  assert(r.statusCode === 429 && (await clientByEmail(other.wid, em('n7'))).length === 0, 'at any business and on any of the checkouts');
  r = await buyPackage(biz, 'n1', net);
  assert(r.statusCode === 200, `someone who already has a record still checks out from that connection (${r.statusCode})`);
  r = await buyShop(biz, 'n8', net);
  const order = (await sql`SELECT client_id FROM orders WHERE workspace_id = ${biz.wid} AND customer_email = ${em('n8')}`).rows[0];
  assert(r.statusCode === 200 && !!order && order.client_id === null && (await clientByEmail(biz.wid, em('n8'))).length === 0, 'the shop still takes the order; it is just not linked to a new record');
  r = await buyPackage(biz, 'elsewhere');
  assert(r.statusCode === 200, 'a buyer on another connection is not affected');

  console.log('\n[3] a business that already has many unpaid records');
  await sql.query(
    `INSERT INTO clients (workspace_id, name, email, stage, source, checkout_pending_at)
     SELECT $1, 'Junk ' || g, 'uc-junk-' || g || '-' || $2 || '@example.com', 'lead', 'package', NOW() - INTERVAL '2 hours' FROM generate_series(1, 25) g`,
    [other.wid, S]);
  const quiet = freshIp();
  r = await buyPackage(other, 'q1', quiet);
  const r2 = await buyPackage(other, 'q2', quiet);
  assert(r.statusCode === 200 && r2.statusCode === 429, `there, one connection gets one new record a day (${r.statusCode}, ${r2.statusCode})`);
  r = await buyPackage(biz, 'q3', quiet);
  assert(r.statusCode === 200, `the same connection is fine at a business that is not being flooded (${r.statusCode})`);
  r = await buyPackage(other, 'q4');
  assert(r.statusCode === 200, 'and a new connection can still buy at the flooded one');

  console.log('\n[4] "leads waiting on a reply" leaves unpaid records out');
  const leadBiz = await mkBiz('d');
  await sql`INSERT INTO clients (workspace_id, name, email, stage, source, created_at, updated_at, checkout_pending_at)
    VALUES (${leadBiz.wid}, 'Typed Only', ${em('typed-only')}, 'lead', 'package', NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days')`;
  const realLead = (await sql`INSERT INTO clients (workspace_id, name, email, stage, source, created_at, updated_at)
    VALUES (${leadBiz.wid}, 'Rhea Real', ${em('real-lead')}, 'lead', 'Website', NOW() - INTERVAL '2 days', NOW() - INTERVAL '2 days') RETURNING id`).rows[0].id;
  const typedOnly = (await clientByEmail(leadBiz.wid, em('typed-only')))[0].id;
  const sug = (await detectSuggestions(leadBiz.wid)).find((x) => x.kind === 'unreplied_leads');
  assert(/^1 lead waiting/.test(sug?.title || ''), `Ivy's suggestion counts the real lead only (${sug?.title})`);
  const att = await clientAttention(leadBiz.wid);
  assert(att[realLead]?.key === 'lead' && !att[typedOnly], 'the client list flags the real lead, not the unpaid checkout');
  const sig = (await computeSignals(leadBiz.wid)).find((x) => x.key === 'leads_waiting');
  assert(sig?.count === 1, `the home screen nudge counts one lead (${sig?.count})`);

  console.log('\n[5] a completed checkout takes the mark off');
  r = await fire('checkout.session.completed', {
    id: `cs_done_${S}`, mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 45000, payment_intent: `pi_done_${S}`,
    metadata: { workspace_id: biz.wid, client_id: made.package, package_id: biz.pkg.id, purpose: 'package' },
  }, biz.acct);
  rows = await clientByEmail(biz.wid, em('package'));
  assert(r.statusCode === 200 && rows[0].checkout_pending_at === null, `a paid package checkout: the buyer is an ordinary client now (${r.statusCode})`);
  const shopOrder = (await sql`SELECT id FROM orders WHERE workspace_id = ${biz.wid} AND client_id = ${made.shop}`).rows[0];
  r = await fire('checkout.session.completed', {
    id: `cs_shop_${S}`, mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 2400, payment_intent: `pi_shop_${S}`,
    metadata: { workspace_id: biz.wid, order_id: shopOrder.id },
  }, biz.acct);
  rows = await clientByEmail(biz.wid, em('shop'));
  assert(r.statusCode === 200 && rows[0].checkout_pending_at === null, 'a completed shop checkout, found through its order');
  rows = await clientByEmail(biz.wid, em('program'));
  assert(rows[0].checkout_pending_at !== null, 'someone else\'s unpaid record is not touched by it');
  r = await buyPackage(legacy, 'legacy');
  const legacyClient = (await clientByEmail(legacy.wid, em('legacy')))[0];
  assert(r.statusCode === 200 && legacyClient?.checkout_pending_at !== null, 'a business on its own payment keys: marked the same way');
  r = await fireLegacy('checkout.session.completed', stripeHas({
    id: `cs_leg_${S}`, mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 45000, payment_intent: `pi_leg_${S}`,
    metadata: { workspace_id: legacy.wid, client_id: legacyClient.id, package_id: legacy.pkg.id, purpose: 'package' },
  }), legacy.wid, 'whsec_uc_legacy');
  assert(r.statusCode === 200 && (await clientByEmail(legacy.wid, em('legacy')))[0].checkout_pending_at === null, `and cleared by its own webhook (${r.statusCode})`);
  // Another business's webhook naming this client changes nothing.
  r = await fire('checkout.session.completed', {
    id: `cs_cross_${S}`, mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 100, payment_intent: `pi_cross_${S}`,
    metadata: { client_id: made.program, purpose: 'package' },
  }, other.acct);
  assert((await clientByEmail(biz.wid, em('program')))[0].checkout_pending_at !== null, 'a checkout at another business cannot clear it');

  console.log('\n[6] the nightly clean-up');
  const old = async (who, { days = 6, ...extra } = {}) => {
    const id = (await sql`INSERT INTO clients (workspace_id, name, email, stage, source, created_at, updated_at, checkout_pending_at)
      VALUES (${biz.wid}, ${`Old ${who}`}, ${em(`old-${who}`)}, 'lead', 'package',
              NOW() - (${String(days)} || ' days')::interval, NOW() - (${String(days)} || ' days')::interval, NOW() - (${String(days)} || ' days')::interval)
      RETURNING id`).rows[0].id;
    if (extra.after) await extra.after(id);
    return id;
  };
  const abandoned = await old('abandoned');
  const recent = await old('recent', { days: 1 });
  const withOrder = await old('order', { after: (id) => sql`INSERT INTO orders (workspace_id, client_id, customer_name, customer_email, status) VALUES (${biz.wid}, ${id}, 'Old order', ${em('old-order')}, 'pending')` });
  const withPaidOrder = await old('paid-order', { after: (id) => sql`INSERT INTO orders (workspace_id, client_id, customer_name, customer_email, status, paid_at) VALUES (${biz.wid}, ${id}, 'Old paid', ${em('old-paid-order')}, 'paid', NOW())` });
  const withBooking = await old('booking', { after: (id) => sql`INSERT INTO bookings (workspace_id, client_id, client_name, client_email, date, start_min, end_min) VALUES (${biz.wid}, ${id}, 'Old booking', ${em('old-booking')}, CURRENT_DATE + 3, 600, 660)` });
  const withNote = await old('edited', { after: (id) => sql`UPDATE clients SET notes = 'Called her, wants Tuesdays', updated_at = NOW() - INTERVAL '1 day' WHERE id = ${id}` });
  const withCard = await old('card', { after: (id) => sql`UPDATE clients SET payment_method_id = 'pm_x', stripe_customer_id = 'cus_x' WHERE id = ${id}` });
  const withAccount = await old('account', { after: (id) => sql`UPDATE clients SET user_id = ${biz.uid} WHERE id = ${id}` });
  const withThread = await old('thread', { after: (id) => sql`INSERT INTO message_threads (workspace_id, client_id) VALUES (${biz.wid}, ${id})` });
  const withHold = await old('held', { after: (id) => sql`INSERT INTO program_checkout_holds (workspace_id, program_id, client_id, kind, limit_id, expires_at) VALUES (${biz.wid}, ${biz.program.id}, ${id}, 'coupon', ${biz.program.id}, NOW() + INTERVAL '20 minutes')` });
  const withOldHold = await old('old-hold', { after: (id) => sql`INSERT INTO program_checkout_holds (workspace_id, program_id, client_id, kind, limit_id, expires_at) VALUES (${biz.wid}, ${biz.program.id}, ${id}, 'coupon', ${biz.program.id}, NOW() - INTERVAL '3 days')` });
  const neverMarked = (await sql`INSERT INTO clients (workspace_id, name, email, stage, source, created_at, updated_at)
    VALUES (${biz.wid}, 'Owner Added', ${em('owner-added')}, 'lead', 'Manual', NOW() - INTERVAL '40 days', NOW() - INTERVAL '40 days') RETURNING id`).rows[0].id;
  // Records the real checkouts made, six days on and never paid for.
  const aged = {};
  for (const [kind, buy] of [['package', buyPackage], ['membership', buyMembership], ['program', buyProgram], ['shop', buyShop]]) {
    await buy(biz, `aged-${kind}`);
    // The same person tried twice before giving up.
    if (kind !== 'shop') await buy(biz, `aged-${kind}`);
    aged[kind] = (await clientByEmail(biz.wid, em(`aged-${kind}`)))[0]?.id;
    await sql`UPDATE clients SET created_at = created_at - INTERVAL '6 days', updated_at = updated_at - INTERVAL '6 days',
                                 checkout_pending_at = checkout_pending_at - INTERVAL '6 days' WHERE id = ${aged[kind]}`;
  }
  r = await prune();
  assert(r.statusCode === 200 && !r.body?.results?.unpaidCheckoutClients?.error, `the nightly job runs clean (${r.statusCode} ${JSON.stringify(r.body?.results?.unpaidCheckoutClients || null)})`);
  const left = async (id) => (await sql`SELECT checkout_pending_at FROM clients WHERE id = ${id}`).rows[0] || null;
  assert((await left(abandoned)) === null, 'an unpaid record six days old with nothing attached is removed');
  assert((await left(withOrder)) === null && (await sql`SELECT COUNT(*)::int AS n FROM orders WHERE customer_email = ${em('old-order')}`).rows[0].n === 1, 'so is one whose only trace is the unpaid shop order (the order row stays)');
  assert((await left(withOldHold)) === null, 'and one whose only trace is a place in a program that stopped being held days ago');
  assert((await left(recent))?.checkout_pending_at != null, 'one from yesterday is left alone: its checkout may still be paid');
  for (const [id, what] of [[withPaidOrder, 'a paid order'], [withBooking, 'a booking'], [withNote, 'an edit by the owner'], [withCard, 'a saved card'], [withThread, 'a conversation'], [withAccount, 'a client account opened on it'], [withHold, 'a place held right now']]) {
    const row = await left(id);
    assert(row !== null, `a record with ${what} is kept`);
    assert(row !== null && row.checkout_pending_at === null, `  and is an ordinary client from then on (${what})`);
  }
  for (const kind of Object.keys(aged)) {
    assert(!!aged[kind] && (await left(aged[kind])) === null, `what an abandoned ${kind} checkout really leaves behind is removed`);
  }
  assert((await left(neverMarked)) !== null, 'a lead the owner added by hand, however old and empty, is never touched');
  assert((await left(made.program))?.checkout_pending_at != null && (await left(made.membership)) !== null, 'today\'s unpaid checkouts are all still there');

  await sql`DELETE FROM rate_limits WHERE key LIKE ${`coclient%${A}.${B}.%`}`;
  for (const b of [biz, other, legacy, leadBiz]) {
    await sql`DELETE FROM orders WHERE workspace_id = ${b.wid}`;
    await sql`DELETE FROM workspaces WHERE id = ${b.wid}`;
    await sql`DELETE FROM users WHERE id = ${b.uid}`;
  }

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); console.log(`\nFAIL: ${pass} passed, ${fail + 1} failed`); process.exit(1); });
