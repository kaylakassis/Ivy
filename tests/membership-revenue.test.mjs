// Membership payments count as revenue.
//
// Every revenue figure reads paid invoices, and a membership payment never
// made one, so a member's first payment and every renewal were missing
// from Finance, the dashboard and everything else. Each payment is now
// recorded as a paid invoice (api/_lib/membershipRevenue.js).
//
// Real handlers against local Postgres. Stripe is a small stand-in built on
// outbound.answer: it serves the invoices, payments and subscriptions this
// file gives it, in the shapes Stripe really sends (the newer one was
// copied from a test-mode account on API version 2025-11-17.clover).
//
//   [1]  reading a Stripe invoice: the newer shape and the older one
//   [2]  a member's first payment reaches Finance and the dashboard, once
//   [3]  a renewal with sales tax: the tax is not income
//   [4]  what is left alone: other subscriptions, unpaid and free invoices,
//        another business's events
//   [5]  the payment event arrives before the membership exists
//   [6]  refunds made in Stripe lower revenue; one made before recording too
//   [7]  the older per-business webhook and the older invoice shape
//   [8]  the daily reconcile: a missed renewal, and a member's history
//   [9]  PayPal membership payments
//   [10] the recorded invoice: what the owner and the member can do with it
//   [11] renewal date on the newer Stripe subscription shape
//   [12] copy
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/membership-revenue.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.STRIPE_SECRET_KEY = 'sk_test_membership_revenue';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_membership_revenue';
process.env.SECRETS_KEY = process.env.SECRETS_KEY || 'a'.repeat(64);
process.env.CRON_SECRET = 'test-cron-secret';
process.env.APP_URL ||= 'https://www.joinivy.ai';

import { outbound } from './_lib/outbound.mjs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { encrypt } from '../api/_lib/secrets.js';
import { keyNumbers } from '../api/_lib/dashboardNumbers.js';
import { serializeInvoice } from '../api/_lib/finance.js';
import { clientProgressForRule } from '../api/_lib/rewards.js';
import { applyPaypalSubscriptionEvent } from '../api/_lib/paypalApply.js';
import { parseWebhookEvent as parsePaypalEvent } from '../api/_lib/payments/paypal.js';
import {
  readStripeInvoice, recordStripeMembershipPayment, recordLatestMembershipInvoice,
} from '../api/_lib/membershipRevenue.js';
import platformWebhook from '../api/webhooks/stripe-platform.js';
import legacyWebhook from '../api/webhooks/stripe/[workspaceId].js';
import financeIndex from '../api/finance/index.js';
import meInvoices from '../api/me/invoices/index.js';
import reconcile from '../api/cron/stripe-reconcile.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const STAMP = Date.now();
const NOW = Math.floor(Date.now() / 1000);

// ── Stripe stand-in ──────────────────────────────────────────────────
const stripe = { invoices: new Map(), intents: new Map(), subsByAccount: new Map(), calls: [], oldVersion: false, down: false };
outbound.answer('api.stripe.com', (url, init) => {
  const p = url.pathname.replace(/^\/v1/, '');
  const method = (init.method || 'GET').toUpperCase();
  const expand = url.searchParams.getAll('expand[]');
  const acct = init.headers?.['Stripe-Account'] || null;
  stripe.calls.push({ method, path: p, expand, acct, query: Object.fromEntries(url.searchParams) });
  if (stripe.down) return { status: 503, body: { error: { message: 'Stripe is having trouble' } } };
  // An account on an older API version has no "payments" on an invoice.
  if (stripe.oldVersion && expand.some((e) => /payments/.test(e))) {
    return { status: 400, body: { error: { type: 'invalid_request_error', message: `This property cannot be expanded (${expand[0]}).` } } };
  }
  const bare = (inv) => { const { payments: _p, ...rest } = inv; return rest; };
  let m;
  if ((m = p.match(/^\/invoices\/([^/]+)$/)) && method === 'GET') {
    const inv = stripe.invoices.get(m[1]);
    if (!inv) return { status: 404, body: { error: { message: `No such invoice: '${m[1]}'` } } };
    return { status: 200, body: expand.includes('payments') ? inv : bare(inv) };
  }
  if (p === '/invoices' && method === 'GET') {
    const subId = url.searchParams.get('subscription');
    const all = [...stripe.invoices.values()]
      .filter((i) => readStripeInvoice(i).subscriptionId === subId && i.status === 'paid')
      .sort((a, b) => b.created - a.created);
    const after = url.searchParams.get('starting_after');
    const start = after ? all.findIndex((i) => i.id === after) + 1 : 0;
    const size = stripe.pageSize || Number(url.searchParams.get('limit')) || 10;
    const page = all.slice(start, start + size);
    return { status: 200, body: { object: 'list', data: page.map((i) => (expand.includes('data.payments') ? i : bare(i))), has_more: start + size < all.length } };
  }
  if ((m = p.match(/^\/payment_intents\/([^/]+)$/)) && method === 'GET') {
    const pi = stripe.intents.get(m[1]);
    if (!pi) return { status: 404, body: { error: { message: `No such payment_intent: '${m[1]}'` } } };
    return { status: 200, body: pi };
  }
  if (p === '/subscriptions' && method === 'GET') {
    return { status: 200, body: { object: 'list', data: stripe.subsByAccount.get(acct) || [], has_more: false } };
  }
  return { status: 404, body: { error: { message: 'not served by this test' } } };
});
const callsTo = (re) => stripe.calls.filter((c) => re.test(`${c.method} ${c.path}`));

// A paid subscription invoice in the newer shape, as Stripe sent it for a
// real test-mode membership: the subscription under parent, the payment in
// a list that is only there when asked for, tax in total_taxes.
let n = 0;
function newInvoice({ subId, cents = 4500, taxCents = 0, paidAt = NOW - 60, status = 'paid', amountPaid = null, metadata = { purpose: 'membership' }, reason = 'subscription_cycle' }) {
  const id = `in_1Mr${STAMP}${++n}`;
  const pi = `pi_3Mr${STAMP}${n}`;
  const paid = amountPaid != null ? amountPaid : (status === 'paid' ? cents + taxCents : 0);
  const inv = {
    id, object: 'invoice', status, billing_reason: reason, currency: 'usd', created: paidAt - 2,
    number: `MRTEST${STAMP}-${String(n).padStart(4, '0')}`,
    amount_due: cents + taxCents, amount_paid: paid, amount_remaining: status === 'paid' ? 0 : cents + taxCents,
    subtotal: cents, total: cents + taxCents, total_excluding_tax: cents,
    total_taxes: taxCents ? [{ amount: taxCents, tax_behavior: 'exclusive', type: 'tax_rate_details' }] : [],
    customer: 'cus_member',
    parent: { type: 'subscription_details', quote_details: null, subscription_details: { metadata, subscription: subId } },
    status_transitions: { finalized_at: paidAt - 1, paid_at: status === 'paid' ? paidAt : null, voided_at: null, marked_uncollectible_at: null },
    lines: { object: 'list', data: [{ id: `il_${n}`, amount: cents, period: { start: paidAt, end: paidAt + 30 * 86400 },
      parent: { type: 'subscription_item_details', subscription_item_details: { subscription: subId, subscription_item: 'si_1' } } }] },
    payments: { object: 'list', has_more: false, data: paid > 0 ? [{ id: `inpay_${n}`, object: 'invoice_payment', amount_paid: paid, status: 'paid',
      payment: { type: 'payment_intent', payment_intent: pi }, status_transitions: { paid_at: paidAt } }] : [] },
  };
  stripe.invoices.set(id, inv);
  stripe.intents.set(pi, { id: pi, object: 'payment_intent', amount: paid, amount_received: paid, currency: 'usd', status: 'succeeded',
    latest_charge: { id: `ch_3Mr${STAMP}${n}`, object: 'charge', amount: paid, amount_refunded: 0, payment_method_details: { type: 'card' } } });
  return { id, pi, inv };
}
// What an event carries: the same invoice without the payments list.
const eventInvoice = (inv) => { const { payments: _p, ...rest } = inv; return rest; };
// The older shape: subscription, payment_intent and tax on the invoice.
function oldInvoice({ subId, cents = 6000, taxCents = 0, paidAt = NOW - 60 }) {
  const id = `in_0Old${STAMP}${++n}`;
  const pi = `pi_0Old${STAMP}${n}`;
  const inv = {
    id, object: 'invoice', status: 'paid', paid: true, billing_reason: 'subscription_cycle', currency: 'usd', created: paidAt - 2,
    number: `OLDTEST${STAMP}-${String(n).padStart(4, '0')}`,
    amount_due: cents + taxCents, amount_paid: cents + taxCents, subtotal: cents, tax: taxCents || null, total: cents + taxCents,
    subscription: subId, payment_intent: pi, charge: `ch_0Old${STAMP}${n}`, customer: 'cus_member',
    subscription_details: { metadata: { purpose: 'membership' } },
    status_transitions: { paid_at: paidAt },
    lines: { object: 'list', data: [{ id: `il_${n}`, amount: cents, subscription: subId, period: { start: paidAt, end: paidAt + 30 * 86400 } }] },
  };
  stripe.invoices.set(id, inv);
  stripe.intents.set(pi, { id: pi, object: 'payment_intent', amount: cents + taxCents, status: 'succeeded',
    latest_charge: { id: `ch_0Old${STAMP}${n}`, amount: cents + taxCents, amount_refunded: 0, payment_method_details: { type: 'us_bank_account' } } });
  return { id, pi, inv };
}

// ── request helpers ──────────────────────────────────────────────────
function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined, req: null,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s ?? this.body; return this; },
    writeHead(c) { this.statusCode = c; return this; },
  };
}
const HOST = 'www.joinivy.ai';
function req({ method = 'GET', cookie, query = {}, body } = {}) {
  return { method, url: '/t', query, body,
    headers: { 'content-type': 'application/json', host: HOST, origin: `https://${HOST}`, 'x-forwarded-for': '10.9.8.7', 'user-agent': 'test', ...(cookie ? { cookie } : {}) } };
}
async function call(handler, r) { const res = mkRes(); res.req = r; await handler(r, res); return res; }
const cookieFor = (uid) => `ivy_session=${signSession(uid)}`;
let evtN = 0;
function sign(payload, secret) {
  const ts = Math.floor(Date.now() / 1000);
  return `t=${ts},v1=${crypto.createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex')}`;
}
async function fire(type, object, acct) {
  const payload = JSON.stringify({ id: `evt_mr_${STAMP}_${++evtN}`, type, account: acct, data: { object } });
  const res = mkRes();
  await platformWebhook({ method: 'POST', url: '/api/webhooks/stripe-platform', body: payload, headers: { 'stripe-signature': sign(payload, process.env.STRIPE_WEBHOOK_SECRET), 'content-type': 'application/json' } }, res);
  return res;
}
async function fireLegacy(type, object, workspaceId, secret) {
  const payload = JSON.stringify({ id: `evt_mrl_${STAMP}_${++evtN}`, type, data: { object } });
  const res = mkRes();
  await legacyWebhook({ method: 'POST', url: `/api/webhooks/stripe/${workspaceId}`, query: { workspaceId }, body: payload, headers: { 'stripe-signature': sign(payload, secret), 'content-type': 'application/json' } }, res);
  return res;
}

// ── fixtures ─────────────────────────────────────────────────────────
async function mkOwner(label, { legacy = false } = {}) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`mr-${label}-${STAMP}@example.com`}, 'x', ${`${label} Owner`}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, ${`${label} Studio`}, ${`mr-${label}-${STAMP}`})
    ON CONFLICT (workspace_id) DO UPDATE SET biz_name = ${`${label} Studio`}, slug = ${`mr-${label}-${STAMP}`}`;
  const acct = `acct_mr_${label}_${STAMP}`;
  const whSecret = `whsec_mr_legacy_${label}`;
  if (legacy) {
    await sql`INSERT INTO finance_settings (workspace_id, stripe_secret_encrypted, stripe_webhook_secret_encrypted, currency)
      VALUES (${wid}, ${encrypt('sk_live_legacy_owner_key')}, ${encrypt(whSecret)}, 'USD')`;
  } else {
    await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, currency)
      VALUES (${wid}, ${acct}, 'complete', 'USD')`;
  }
  return { uid: u, wid, acct, whSecret, cookie: cookieFor(u) };
}
async function mkClient(label, wid, { withUser = false } = {}) {
  const email = `mr-${label}-${STAMP}@example.com`.toLowerCase();
  let uid = null;
  if (withUser) {
    uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${email}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  }
  const cid = (await sql`INSERT INTO clients (workspace_id, user_id, name, email, stage) VALUES (${wid}, ${uid}, ${label}, ${email}, 'active') RETURNING id`).rows[0].id;
  return { cid, uid, email, cookie: uid ? cookieFor(uid) : null };
}
async function mkTier(wid, name, cents) {
  return (await sql`INSERT INTO memberships (workspace_id, name, price_cents, interval, stripe_product_id, stripe_price_id)
    VALUES (${wid}, ${name}, ${cents}, 'month', ${`prod_${name}_${STAMP}`}, ${`price_${name}_${STAMP}`}) RETURNING *`).rows[0];
}
async function mkMember(wid, tier, cid, subId) {
  return (await sql`INSERT INTO client_memberships (workspace_id, client_id, membership_id, membership_name, price_cents, interval, stripe_subscription_id, status)
    VALUES (${wid}, ${cid}, ${tier.id}, ${tier.name}, ${tier.price_cents}, 'month', ${subId}, 'active') RETURNING *`).rows[0];
}
const recorded = (wid, sourceId) => sql`SELECT * FROM invoices WHERE workspace_id = ${wid} AND source = 'membership' AND source_id = ${sourceId}`.then((r) => r.rows);
const ledgerOf = (invoiceId) => sql`SELECT * FROM invoice_payments WHERE invoice_id = ${invoiceId} ORDER BY created_at`.then((r) => r.rows);
const finance = async (o) => (await call(financeIndex, req({ cookie: o.cookie }))).body?.summary;
const membershipRows = (wid) => sql`SELECT COUNT(*)::int AS n FROM invoices WHERE workspace_id = ${wid} AND source = 'membership'`.then((r) => r.rows[0].n);

async function run() {
  await ensureSchemaApplied();
  const A = await mkOwner('alpha');
  const B = await mkOwner('beta');
  const L = await mkOwner('legacy', { legacy: true });
  const cleanupUsers = [A.uid, B.uid, L.uid];
  const gold = await mkTier(A.wid, 'Gold', 4500);
  const dana = await mkClient('Dana Member', A.wid, { withUser: true });
  cleanupUsers.push(dana.uid);
  const subA = `sub_mr_a_${STAMP}`;
  await mkMember(A.wid, gold, dana.cid, subA);

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[1] reading a Stripe invoice');
  {
    const a = newInvoice({ subId: 'sub_shape', cents: 4500, taxCents: 360, paidAt: 1798619998 });
    let r = readStripeInvoice(a.inv);
    assert(r.id === a.id && r.subscriptionId === 'sub_shape' && r.status === 'paid', 'newer shape: the subscription is read from invoice.parent');
    assert(r.amountPaidCents === 4860 && r.netCents === 4500 && r.taxCents === 360, `newer shape: collected 48.60, of which 3.60 is tax (${r.amountPaidCents}/${r.netCents}/${r.taxCents})`);
    assert(r.payments?.length === 1 && r.payments[0].id === a.pi && r.payments[0].cents === 4860, 'newer shape: the payment comes from the payments list');
    assert(r.paidAt.getTime() === 1798619998000 && r.number === a.inv.number && r.currency === 'USD', 'paid time, number and currency are read');
    r = readStripeInvoice(eventInvoice(a.inv));
    assert(r.payments === null && r.subscriptionId === 'sub_shape', 'an event carries no payments list: the payment is "not known", not "none"');
    const o = oldInvoice({ subId: 'sub_shape_old', cents: 6000, taxCents: 480 });
    r = readStripeInvoice(o.inv);
    assert(r.subscriptionId === 'sub_shape_old' && r.amountPaidCents === 6480 && r.netCents === 6000 && r.taxCents === 480, 'older shape: subscription and tax are read from the invoice itself');
    assert(r.payments?.length === 1 && r.payments[0].id === o.pi && r.payments[0].cents === 6480, 'older shape: the payment is invoice.payment_intent');
    r = readStripeInvoice({ ...o.inv, subscription: { id: 'sub_expanded' }, payment_intent: { id: 'pi_expanded' } });
    assert(r.subscriptionId === 'sub_expanded' && r.payments[0].id === 'pi_expanded', 'expanded objects are read by their id');
    assert(readStripeInvoice(null).id === null && readStripeInvoice({}).subscriptionId === null, 'an empty object reads as nothing');
    stripe.invoices.delete(a.id); stripe.invoices.delete(o.id);
  }

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[2] a first payment reaches Finance and the dashboard, once');
  const before = await finance(A);
  const dashBefore = await keyNumbers(A.wid, 'UTC');
  assert(before.totalPaid === 0 && before.monthPaid === 0, 'before: Finance shows no revenue');
  const first = newInvoice({ subId: subA, cents: 4500, reason: 'subscription_create' });
  stripe.calls.length = 0;
  let r = await fire('invoice.paid', eventInvoice(first.inv), A.acct);
  assert(r.statusCode === 200 && r.body.applied === 'membership-payment' && r.body.result === 'recorded', `invoice.paid records the payment (${JSON.stringify(r.body)})`);
  let rows = await recorded(A.wid, first.id);
  const inv1 = rows[0];
  assert(rows.length === 1 && inv1.status === 'paid' && Number(inv1.total) === 45 && Number(inv1.paid_amount) === 45, `one paid invoice for $45 (${rows.length}, ${inv1?.status}, ${inv1?.total})`);
  assert(inv1.client_id === dana.cid && inv1.client_name === 'Dana Member' && inv1.client_email === dana.email, 'it belongs to the member');
  assert(inv1.number === first.inv.number, `it carries the number on the receipt Stripe sent (${inv1.number})`);
  assert(new Date(inv1.paid_at).getTime() === first.inv.status_transitions.paid_at * 1000, 'it is dated when Stripe says it was paid');
  assert(inv1.paid_method === 'card' && inv1.stripe_payment_intent === first.pi && inv1.currency === 'USD', 'paid by card, with the payment id');
  assert(inv1.items.length === 1 && /^Membership: Gold \(.+ to .+\)$/.test(inv1.items[0].description) && Number(inv1.items[0].rate) === 45, `one line naming the membership and its period (${inv1.items[0]?.description})`);
  let led = await ledgerOf(inv1.id);
  assert(led.length === 1 && led[0].provider === 'stripe' && led[0].provider_payment_id === first.pi && Number(led[0].amount) === 45, 'its payment is in the payments ledger');
  assert(callsTo(/GET \/invoices\//).length === 1 && callsTo(/GET \/invoices\//)[0].expand.includes('payments') && callsTo(/GET \/invoices\//)[0].acct === A.acct, 'the payment id was asked for from Stripe, on the business\'s own account');
  let fin = await finance(A);
  assert(fin.totalPaid === 45 && fin.monthPaid === 45 && fin.yearPaid === 45, `Finance now shows $45 (${fin.totalPaid}/${fin.monthPaid}/${fin.yearPaid})`);
  let dash = await keyNumbers(A.wid, 'UTC');
  const dashRevenue = (d) => JSON.stringify(d).match(/"(thisMonth|revenueThisMonth|monthRevenue)":\s*([\d.]+)/)?.[2];
  assert(JSON.stringify(dash) !== JSON.stringify(dashBefore) && JSON.stringify(dash).includes('45'), `the dashboard's numbers moved too (${dashRevenue(dash) ?? 'see keyNumbers'})`);

  stripe.calls.length = 0;
  r = await fire('invoice.payment_succeeded', eventInvoice(first.inv), A.acct);
  assert(r.statusCode === 200 && r.body.result === 'already', 'the second event Stripe sends for the same payment adds nothing');
  r = await fire('invoice.paid', eventInvoice(first.inv), A.acct);
  assert(r.body.result === 'already' && stripe.calls.length === 0, 'a repeated event adds nothing and asks Stripe nothing');
  const both = await Promise.all([
    recordStripeMembershipPayment({ workspaceId: A.wid, invoice: first.inv }),
    recordStripeMembershipPayment({ workspaceId: A.wid, invoice: first.inv }),
  ]);
  assert(both.every((x) => x === 'already') && (await recorded(A.wid, first.id)).length === 1, 'still one invoice');
  fin = await finance(A);
  assert(fin.totalPaid === 45 && fin.counts.paid === 1, 'and Finance still shows $45 from one paid invoice');
  // Two deliveries at the same moment, before either has written.
  const twin = newInvoice({ subId: subA, cents: 4500 });
  const raced = await Promise.all([
    recordStripeMembershipPayment({ workspaceId: A.wid, invoice: twin.inv }),
    recordStripeMembershipPayment({ workspaceId: A.wid, invoice: twin.inv }),
    recordStripeMembershipPayment({ workspaceId: A.wid, invoice: twin.inv }),
  ]);
  assert(raced.filter((x) => x === 'recorded').length === 1 && raced.filter((x) => x === 'already').length === 2, `three deliveries at once record it once (${raced.join(', ')})`);
  rows = await recorded(A.wid, twin.id);
  assert(rows.length === 1 && (await ledgerOf(rows[0].id)).length === 1, 'one invoice and one ledger row');
  assert((await finance(A)).totalPaid === 90, 'Finance: $90');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[3] a renewal with sales tax');
  const taxed = newInvoice({ subId: subA, cents: 4500, taxCents: 360 });
  r = await fire('invoice.paid', eventInvoice(taxed.inv), A.acct);
  rows = await recorded(A.wid, taxed.id);
  assert(r.body.result === 'recorded' && Number(rows[0].total) === 45 && Number(rows[0].paid_amount) === 48.6, `the invoice is for $45; $48.60 was collected (${rows[0]?.total}/${rows[0]?.paid_amount})`);
  assert(/including \$3\.60 sales tax/.test(rows[0].activity[0].text), `its history says so (${rows[0].activity[0]?.text})`);
  fin = await finance(A);
  assert(fin.totalPaid === 135, `revenue rises by $45, not $48.60: tax collected for the state is not income (${fin.totalPaid})`);
  led = await ledgerOf(rows[0].id);
  assert(led.length === 1 && Number(led[0].amount) === 48.6, 'the ledger holds the full $48.60, so a refund can give all of it back');
  // Credit on the customer's Stripe balance paid part of it.
  const credit = newInvoice({ subId: subA, cents: 4500, amountPaid: 3000 });
  r = await fire('invoice.paid', eventInvoice(credit.inv), A.acct);
  assert(r.body.result === 'recorded' && (await finance(A)).totalPaid === 165, 'a payment partly covered by account credit counts only the $30 collected');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[4] what is left alone');
  const countA = await membershipRows(A.wid);
  const finA = (await finance(A)).totalPaid;
  const program = newInvoice({ subId: `sub_program_${STAMP}`, cents: 9900, metadata: { purpose: 'program' } });
  r = await fire('invoice.paid', eventInvoice(program.inv), A.acct);
  assert(r.statusCode === 200 && r.body.result === 'no-membership', 'a program subscription\'s invoice is acknowledged and not recorded');
  const stranger = newInvoice({ subId: `sub_made_in_stripe_${STAMP}`, cents: 2000, metadata: {} });
  r = await fire('invoice.payment_succeeded', eventInvoice(stranger.inv), A.acct);
  assert(r.statusCode === 200 && r.body.result === 'no-membership', 'so is a subscription the app knows nothing about');
  r = await fire('invoice.paid', { id: `in_oneoff_${STAMP}`, object: 'invoice', status: 'paid', amount_paid: 5000, total: 5000, currency: 'usd' }, A.acct);
  assert(r.statusCode === 200 && r.body.result === 'not-subscription', 'and an invoice that is not for a subscription');
  const open = newInvoice({ subId: subA, cents: 4500, status: 'open' });
  r = await fire('invoice.paid', eventInvoice(open.inv), A.acct);
  assert(r.body.result === 'not-paid', 'an unpaid invoice is not revenue');
  const free = newInvoice({ subId: subA, cents: 0 });
  r = await fire('invoice.paid', eventInvoice(free.inv), A.acct);
  assert(r.body.result === 'not-paid', 'a free period ($0) records nothing');
  // Another business's account sends an event naming this member's subscription.
  const cross = newInvoice({ subId: subA, cents: 4500 });
  r = await fire('invoice.paid', eventInvoice(cross.inv), B.acct);
  assert(r.statusCode === 200 && r.body.result === 'no-membership' && (await membershipRows(B.wid)) === 0, 'an event from another business\'s account cannot record against this one');
  r = await fire('invoice.paid', eventInvoice(cross.inv), `acct_unknown_${STAMP}`);
  assert(r.statusCode === 200 && /unknown connected account/.test(r.body.ignored || ''), 'an account no business is connected to is ignored');
  assert((await membershipRows(A.wid)) === countA && (await finance(A)).totalPaid === finA && (await finance(B)).totalPaid === 0, 'none of these changed anyone\'s revenue');
  stripe.invoices.delete(cross.id);

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[5] the payment event arrives before the membership exists');
  const silver = await mkTier(A.wid, 'Silver', 2500);
  const eli = await mkClient('Eli Early', A.wid);
  const subE = `sub_mr_e_${STAMP}`;
  const early = newInvoice({ subId: subE, cents: 2500, reason: 'subscription_create', metadata: { purpose: 'membership', workspace_id: A.wid, membership_id: silver.id, client_id: eli.cid } });
  r = await fire('invoice.paid', eventInvoice(early.inv), A.acct);
  assert(r.statusCode === 200 && r.body.result === 'no-membership' && (await recorded(A.wid, early.id)).length === 0, 'with no membership row yet, the payment event is acknowledged and nothing is recorded');
  const subObject = {
    id: subE, object: 'subscription', status: 'active', cancel_at_period_end: false, customer: 'cus_eli',
    latest_invoice: early.id, metadata: { purpose: 'membership', workspace_id: A.wid, membership_id: silver.id, client_id: eli.cid },
    items: { data: [{ id: 'si_e', price: { id: silver.stripe_price_id }, current_period_end: NOW + 30 * 86400 }] },
  };
  r = await fire('customer.subscription.created', subObject, A.acct);
  assert(r.statusCode === 200 && r.body.result === 'created' && r.body.payment === 'recorded', `the subscription event creates the membership and records its payment (${JSON.stringify(r.body)})`);
  rows = await recorded(A.wid, early.id);
  assert(rows.length === 1 && rows[0].client_id === eli.cid && Number(rows[0].total) === 25 && /Membership: Silver/.test(rows[0].items[0].description), 'recorded against the right member and tier');
  stripe.calls.length = 0;
  r = await fire('customer.subscription.updated', subObject, A.acct);
  assert(r.body.payment === 'already' && stripe.calls.length === 0 && (await recorded(A.wid, early.id)).length === 1, 'a later subscription event finds it recorded and asks Stripe nothing');
  // Stripe is down while the subscription event is handled: the membership
  // still changes state, and the payment is picked up later.
  const later = newInvoice({ subId: subE, cents: 2500 });
  stripe.down = true;
  r = await fire('customer.subscription.updated', { ...subObject, latest_invoice: later.id, status: 'past_due' }, A.acct);
  stripe.down = false;
  const cmE = (await sql`SELECT status FROM client_memberships WHERE stripe_subscription_id = ${subE}`).rows[0];
  assert(r.statusCode === 200 && r.body.result === 'ok' && r.body.payment === null && cmE.status === 'past_due', 'a Stripe outage does not stop the membership\'s state from being saved');
  stripe.down = true;
  r = await fire('invoice.paid', eventInvoice(later.inv), A.acct);
  stripe.down = false;
  assert(r.statusCode >= 500 && (await recorded(A.wid, later.id)).length === 0, `a payment event that cannot be completed is handed back for Stripe to send again (${r.statusCode})`);
  r = await fire('invoice.paid', eventInvoice(later.inv), A.acct);
  assert(r.statusCode === 200 && r.body.result === 'recorded', 'and the retry records it');
  await settle();

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[6] refunds made in Stripe');
  const finBeforeRefund = (await finance(A)).totalPaid;
  r = await fire('charge.refunded', { id: `ch_r1_${STAMP}`, object: 'charge', payment_intent: twin.pi, amount: 4500, amount_refunded: 1500, metadata: {} }, A.acct);
  rows = await recorded(A.wid, twin.id);
  assert(r.statusCode === 200 && r.body.applied === 'invoice-refund-synced' && Number(rows[0].refunded_amount) === 15 && rows[0].status === 'paid', `a part refund in Stripe is noted on the membership invoice (${JSON.stringify(r.body)})`);
  assert((await finance(A)).totalPaid === finBeforeRefund - 15, 'and revenue drops by the $15 given back');
  r = await fire('charge.refunded', { id: `ch_r1_${STAMP}`, object: 'charge', payment_intent: twin.pi, amount: 4500, amount_refunded: 4500, metadata: {} }, A.acct);
  rows = await recorded(A.wid, twin.id);
  assert(rows[0].status === 'refunded' && Number(rows[0].refunded_amount) === 45 && (await finance(A)).totalPaid === finBeforeRefund - 45, 'a full refund takes the whole payment out of revenue');
  await settle();
  // A payment from before this existed that was refunded in the meantime.
  const wasRefunded = newInvoice({ subId: subA, cents: 4500, paidAt: NOW - 40 * 86400 });
  stripe.intents.get(wasRefunded.pi).latest_charge.amount_refunded = 2000;
  const finMid = (await finance(A)).totalPaid;
  const res6 = await recordStripeMembershipPayment({ workspaceId: A.wid, invoice: eventInvoice(wasRefunded.inv), creds: { secretKey: 'sk_test_x', stripeAccount: A.acct } });
  rows = await recorded(A.wid, wasRefunded.id);
  assert(res6 === 'recorded' && Number(rows[0].refunded_amount) === 20 && rows[0].status === 'paid', `a payment already part refunded is recorded with its refund (${rows[0]?.refunded_amount})`);
  assert((await finance(A)).totalPaid === finMid + 25, 'so it adds the $25 kept, not $45');
  const fully = newInvoice({ subId: subA, cents: 4500, paidAt: NOW - 70 * 86400 });
  stripe.intents.get(fully.pi).latest_charge.amount_refunded = 4500;
  await recordStripeMembershipPayment({ workspaceId: A.wid, invoice: fully.inv, creds: { secretKey: 'sk_test_x', stripeAccount: A.acct } });
  rows = await recorded(A.wid, fully.id);
  assert(rows[0].status === 'refunded' && (await finance(A)).totalPaid === finMid + 25, 'one refunded in full is on record and adds nothing');
  assert(new Date(rows[0].paid_at).getTime() === fully.inv.status_transitions.paid_at * 1000 && String(rows[0].issue_date instanceof Date ? rows[0].issue_date.toISOString() : rows[0].issue_date).slice(0, 10) === new Date(fully.inv.status_transitions.paid_at * 1000).toISOString().slice(0, 10),
    'an old payment keeps its own date, so it lands in the month it was paid');
  const monthNow = (await finance(A)).monthPaid;
  const oldOne = newInvoice({ subId: subA, cents: 4500, paidAt: NOW - 400 * 86400 });
  await recordStripeMembershipPayment({ workspaceId: A.wid, invoice: oldOne.inv });
  fin = await finance(A);
  assert(fin.monthPaid === monthNow && fin.totalPaid === finMid + 70, 'a payment from over a year ago raises the all-time total and leaves this month alone');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[7] the older webhook and the older invoice shape');
  const bronze = await mkTier(L.wid, 'Bronze', 6000);
  const lee = await mkClient('Lee Legacy', L.wid);
  const subL = `sub_mr_l_${STAMP}`;
  await mkMember(L.wid, bronze, lee.cid, subL);
  stripe.oldVersion = true;
  const legacyInv = oldInvoice({ subId: subL, cents: 6000, taxCents: 480 });
  stripe.calls.length = 0;
  r = await fireLegacy('invoice.payment_succeeded', legacyInv.inv, L.wid, L.whSecret);
  assert(r.statusCode === 200 && r.body.applied === 'membership-payment' && r.body.result === 'recorded', `the per-business webhook records it (${JSON.stringify(r.body)})`);
  rows = await recorded(L.wid, legacyInv.id);
  assert(rows.length === 1 && Number(rows[0].total) === 60 && Number(rows[0].paid_amount) === 64.8 && rows[0].stripe_payment_intent === legacyInv.pi, 'older shape: $60 invoice, $64.80 collected, payment id from the invoice');
  assert(rows[0].paid_method === 'ach' && /by bank transfer/.test(rows[0].activity[0].text), `a bank payment is recorded as one (${rows[0].paid_method})`);
  assert(callsTo(/GET \/invoices/).length === 0 && callsTo(/GET \/payment_intents\//).every((c) => c.acct === null), 'no invoice lookup was needed, and calls used the business\'s own key');
  r = await fireLegacy('invoice.paid', legacyInv.inv, L.wid, L.whSecret);
  assert(r.body.result === 'already' && (await finance(L)).totalPaid === 60, 'the twin event adds nothing; Finance shows $60');
  r = await fireLegacy('charge.refunded', { id: `ch_l_${STAMP}`, payment_intent: legacyInv.pi, amount: 6480, amount_refunded: 6480, metadata: {} }, L.wid, L.whSecret);
  rows = await recorded(L.wid, legacyInv.id);
  assert(rows[0].status === 'refunded' && (await finance(L)).totalPaid === 0, 'a refund through the older webhook takes it back out');
  await settle();
  // An account on an older version refuses the newer "payments" field: the
  // request is made again without it and the payment is still recorded.
  const subL2 = `sub_mr_l2_${STAMP}`;
  await mkMember(L.wid, bronze, lee.cid, subL2);
  const legacy2 = oldInvoice({ subId: subL2, cents: 6000 });
  stripe.calls.length = 0;
  const viaSub = await recordLatestMembershipInvoice({ workspaceId: L.wid, sub: { id: subL2, latest_invoice: legacy2.id }, creds: { secretKey: 'sk_live_legacy_owner_key' } });
  const lookups = callsTo(/GET \/invoices\//);
  assert(viaSub === 'recorded' && lookups.length === 2 && lookups[0].expand.length === 1 && lookups[1].expand.length === 0, `refused the newer field, it asks again without it (${viaSub}, ${lookups.length} lookups)`);
  stripe.oldVersion = false;

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[8] the daily reconcile');
  const C = await mkOwner('gamma');
  cleanupUsers.push(C.uid);
  const basic = await mkTier(C.wid, 'Basic', 3000);
  const hana = await mkClient('Hana History', C.wid);
  const ivo = await mkClient('Ivo New', C.wid);
  const subH = `sub_mr_h_${STAMP}`, subI = `sub_mr_i_${STAMP}`;
  await mkMember(C.wid, basic, hana.cid, subH);
  await mkMember(C.wid, basic, ivo.cid, subI);
  // Hana has paid for five months; nothing was ever recorded.
  const history = [150, 120, 90, 60, 30].map((d) => newInvoice({ subId: subH, cents: 3000, paidAt: NOW - d * 86400 }));
  const latestH = newInvoice({ subId: subH, cents: 3000, paidAt: NOW - 3600 });
  // Ivo's renewal is drafted and not paid yet.
  const draftI = newInvoice({ subId: subI, cents: 3000, status: 'draft' });
  const subFor = (id, latest, priceId) => ({ id, object: 'subscription', status: 'active', cancel_at_period_end: false, customer: 'cus_x',
    latest_invoice: eventInvoice(latest.inv), metadata: {}, items: { data: [{ id: 'si_x', price: { id: priceId }, current_period_end: NOW + 20 * 86400 }] } });
  stripe.subsByAccount.set(C.acct, [subFor(subH, latestH, basic.stripe_price_id), subFor(subI, draftI, basic.stripe_price_id)]);
  await sql`UPDATE finance_settings SET stripe_reconciled_at = NOW() WHERE workspace_id <> ${C.wid}`;
  const runReconcile = async () => {
    await sql`UPDATE finance_settings SET stripe_reconciled_at = NULL WHERE workspace_id = ${C.wid}`;
    stripe.calls.length = 0;
    const res = mkRes();
    await reconcile({ method: 'GET', url: '/api/cron/stripe-reconcile', query: {}, headers: { authorization: 'Bearer test-cron-secret' } }, res);
    return res;
  };
  stripe.pageSize = 2; // several pages of history
  r = await runReconcile();
  assert(r.statusCode === 200 && r.body.paymentsRecorded === 6 && r.body.paymentErrors === 0, `the reconcile records the missed renewal and five months of history (${JSON.stringify({ rec: r.body?.paymentsRecorded, err: r.body?.paymentErrors, ws: r.body?.workspaces })})`);
  assert(callsTo(/GET \/subscriptions$/).some((c) => c.acct === C.acct && c.expand.includes('data.latest_invoice')), 'it asks for each subscription together with its latest invoice');
  for (const h of [...history, latestH]) {
    const got = await recorded(C.wid, h.id);
    if (got.length !== 1 || new Date(got[0].paid_at).getTime() !== h.inv.status_transitions.paid_at * 1000) { assert(false, `history invoice ${h.id} recorded once with its own date`); }
  }
  assert((await membershipRows(C.wid)) === 6, 'six paid invoices, each dated when it was paid');
  fin = await finance(C);
  assert(fin.totalPaid === 180, `Finance shows the $180 of membership income (${fin.totalPaid})`);
  assert((await recorded(C.wid, draftI.id)).length === 0, 'an unpaid renewal is not recorded');
  let stamps = (await sql`SELECT stripe_subscription_id AS s, revenue_synced_to FROM client_memberships WHERE workspace_id = ${C.wid}`).rows;
  assert(stamps.every((x) => x.revenue_synced_to), 'both memberships are marked as read');
  r = await runReconcile();
  assert(r.body.paymentsRecorded === 0 && callsTo(/GET \/invoices/).length === 0 && callsTo(/GET \/payment_intents/).length === 0 && (await membershipRows(C.wid)) === 6,
    `the next day's run records nothing twice and asks Stripe only for the subscriptions (${stripe.calls.length} call(s))`);
  // Ivo's renewal is paid overnight; no payment event arrives.
  const paidI = newInvoice({ subId: subI, cents: 3000 });
  stripe.subsByAccount.set(C.acct, [subFor(subH, latestH, basic.stripe_price_id), subFor(subI, paidI, basic.stripe_price_id)]);
  r = await runReconcile();
  assert(r.body.paymentsRecorded === 1 && (await recorded(C.wid, paidI.id)).length === 1 && (await finance(C)).totalPaid === 210, 'a renewal whose payment event never arrived is recorded by the next run');
  assert(callsTo(/GET \/invoices$/).length === 0, 'without reading the history again');
  // Stripe fails part way through a member's history: nothing is marked
  // as read, and the next run finishes the job without doubling anything.
  const D = await mkOwner('delta');
  cleanupUsers.push(D.uid);
  const dTier = await mkTier(D.wid, 'Plus', 2000);
  const jo = await mkClient('Jo Halfway', D.wid);
  const subJ = `sub_mr_j_${STAMP}`;
  await mkMember(D.wid, dTier, jo.cid, subJ);
  const jHist = [90, 60, 30].map((d) => newInvoice({ subId: subJ, cents: 2000, paidAt: NOW - d * 86400 }));
  stripe.intents.delete(jHist[1].pi); // 404: not worth retrying, recorded without refund details
  stripe.pageSize = 100;
  let fromHistory = await (await import('../api/_lib/membershipRevenue.js')).backfillMembershipHistory({ workspaceId: D.wid, subscriptionId: subJ, creds: { secretKey: 'sk_test_x', stripeAccount: D.acct }, deadline: Date.now() - 1 });
  assert(fromHistory === 0 && !(await sql`SELECT revenue_synced_to FROM client_memberships WHERE stripe_subscription_id = ${subJ}`).rows[0].revenue_synced_to, 'a run that is out of time records nothing and does not mark the history as read');
  fromHistory = await (await import('../api/_lib/membershipRevenue.js')).backfillMembershipHistory({ workspaceId: D.wid, subscriptionId: subJ, creds: { secretKey: 'sk_test_x', stripeAccount: D.acct } });
  assert(fromHistory === 3 && (await finance(D)).totalPaid === 60, `the next run reads all three (${fromHistory})`);
  fromHistory = await (await import('../api/_lib/membershipRevenue.js')).backfillMembershipHistory({ workspaceId: D.wid, subscriptionId: subJ, creds: { secretKey: 'sk_test_x', stripeAccount: D.acct } });
  assert(fromHistory === 0 && (await membershipRows(D.wid)) === 3, 'and a history already read is not read again');
  stripe.pageSize = null;

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[9] PayPal membership payments');
  const P = await mkOwner('paypal');
  cleanupUsers.push(P.uid);
  const pTier = await mkTier(P.wid, 'Club', 3500);
  const pat = await mkClient('Pat Paypal', P.wid);
  const ppSub = `I-MR${STAMP}`;
  const activated = parsePaypalEvent({ id: `WH-a-${STAMP}`, event_type: 'BILLING.SUBSCRIPTION.ACTIVATED',
    resource: { id: ppSub, plan_id: 'P-1', custom_id: JSON.stringify({ workspace_id: P.wid, membership_id: pTier.id, client_id: pat.cid }), billing_info: { next_billing_time: new Date(Date.now() + 30 * 86400000).toISOString() } } });
  assert((await applyPaypalSubscriptionEvent({ parsed: activated })) === 'created', 'PayPal: the activation creates the membership');
  const sale = (id, total) => parsePaypalEvent({ id: `WH-${id}`, event_type: 'PAYMENT.SALE.COMPLETED',
    resource: { id, billing_agreement_id: ppSub, state: 'completed', amount: { total, currency: 'USD' }, create_time: new Date((NOW - 120) * 1000).toISOString() } });
  let pr = await applyPaypalSubscriptionEvent({ parsed: sale(`SALE1${STAMP}`, '35.00') });
  rows = await recorded(P.wid, `paypal:SALE1${STAMP}`);
  assert(pr === 'renewed' && rows.length === 1 && Number(rows[0].total) === 35 && Number(rows[0].paid_amount) === 35 && rows[0].paid_method === 'paypal', `a PayPal payment is recorded as a paid $35 invoice (${pr}, ${rows.length})`);
  assert(rows[0].client_id === pat.cid && new Date(rows[0].paid_at).getTime() === (NOW - 120) * 1000 && /by PayPal/.test(rows[0].activity[0].text), 'for the member, dated when PayPal took it');
  led = await ledgerOf(rows[0].id);
  assert(led.length === 1 && led[0].provider === 'manual' && Number(led[0].amount) === 35, 'its ledger row is the kind refunded by hand (PayPal refunds for these are made in PayPal)');
  pr = await applyPaypalSubscriptionEvent({ parsed: sale(`SALE1${STAMP}`, '35.00') });
  assert(pr === 'renewed' && (await membershipRows(P.wid)) === 1 && (await finance(P)).totalPaid === 35, 'the same sale sent again adds nothing; Finance shows $35');
  await applyPaypalSubscriptionEvent({ parsed: sale(`SALE2${STAMP}`, '35.00') });
  assert((await finance(P)).totalPaid === 70, 'the next month\'s payment makes it $70');
  // A sale that arrives before the activation, carrying the subscription's custom data.
  const quin = await mkClient('Quin Quick', P.wid);
  const ppSub2 = `I-MR2${STAMP}`;
  const earlySale = parsePaypalEvent({ id: `WH-e-${STAMP}`, event_type: 'PAYMENT.SALE.COMPLETED',
    resource: { id: `SALE3${STAMP}`, billing_agreement_id: ppSub2, amount: { total: '35.00', currency: 'USD' },
      custom: JSON.stringify({ workspace_id: P.wid, membership_id: pTier.id, client_id: quin.cid }) } });
  pr = await applyPaypalSubscriptionEvent({ parsed: earlySale });
  assert(pr === 'created' && (await recorded(P.wid, `paypal:SALE3${STAMP}`)).length === 1, 'a payment that beats the activation creates the membership and is still recorded');
  const orphan = parsePaypalEvent({ id: `WH-o-${STAMP}`, event_type: 'PAYMENT.SALE.COMPLETED',
    resource: { id: `SALE4${STAMP}`, billing_agreement_id: `I-NOBODY${STAMP}`, amount: { total: '10.00', currency: 'USD' } } });
  pr = await applyPaypalSubscriptionEvent({ parsed: orphan });
  assert(pr === 'missing-metadata' && (await finance(P)).totalPaid === 105, 'a sale for a subscription nobody knows records nothing');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[10] the recorded invoice');
  const row1 = (await recorded(A.wid, first.id))[0];
  const ser = serializeInvoice(row1);
  assert(ser.source === 'membership' && ser.status === 'paid' && ser.total === 45, 'the owner\'s app is told it is a membership payment');
  assert(ser.allowed.delete.ok === false && ser.allowed.edit.ok === false && ser.allowed.void.ok === false, 'it cannot be deleted, edited or voided: money moved');
  assert(ser.allowed.refund.ok === true && ser.allowed.archive.ok === true, 'it can be refunded, and archived to tidy the list');
  assert(serializeInvoice({ ...row1, source: null }).source === null, 'an ordinary invoice has no source');
  const portal = await call(meInvoices, req({ cookie: dana.cookie }));
  const mine = (portal.body?.invoices || []).filter((i) => i.number === first.inv.number);
  assert(portal.statusCode === 200 && mine.length === 1 && mine[0].status === 'paid' && mine[0].amountDue === 0, 'the member sees it in their portal as paid, with nothing owed');
  // The business already has an invoice with the same number.
  const clash = newInvoice({ subId: subA, cents: 4500 });
  await sql`INSERT INTO invoices (workspace_id, number, client_name, status, items) VALUES (${A.wid}, ${clash.inv.number}, 'Someone Else', 'draft', '[]'::jsonb)`;
  const clashRes = await recordStripeMembershipPayment({ workspaceId: A.wid, invoice: clash.inv });
  rows = await recorded(A.wid, clash.id);
  assert(clashRes === 'recorded' && rows.length === 1 && /^MEM-[A-Z0-9]+$/.test(rows[0].number) && rows[0].number !== clash.inv.number, `a number the business already used does not lose the payment: it is recorded as ${rows[0]?.number}`);
  // Reward progress: membership dues never counted toward spend rewards.
  const spend = await clientProgressForRule(A.wid, { type: 'spend', threshold: 10 });
  const danaSpend = spend.find((s) => s.clientId === dana.cid);
  assert(danaSpend && Number(danaSpend.current) === 0, `recorded membership payments do not earn spend rewards (${danaSpend?.current})`);
  await sql`INSERT INTO invoices (workspace_id, number, client_id, client_name, status, items, paid_at, paid_amount) VALUES (${A.wid}, ${`INV-MR-${STAMP}`}, ${dana.cid}, 'Dana Member', 'paid', ${JSON.stringify([{ id: 'x', description: 'Session', quantity: 1, rate: 80 }])}::jsonb, NOW(), 80)`;
  const spend2 = (await clientProgressForRule(A.wid, { type: 'spend', threshold: 10 })).find((s) => s.clientId === dana.cid);
  assert(Number(spend2.current) === 80, 'an ordinary paid invoice still does');
  // A member whose client record was removed keeps the money on the books.
  const noClient = await recordStripeMembershipPayment({ workspaceId: A.wid, invoice: newInvoice({ subId: `sub_gone_${STAMP}`, cents: 100 }).inv });
  assert(noClient === 'no-membership', 'a subscription with no membership row is never guessed at');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[11] renewal date on the newer subscription shape');
  const cpe = NOW + 17 * 86400;
  r = await fire('customer.subscription.updated', { id: subA, object: 'subscription', status: 'active', cancel_at_period_end: false, customer: 'cus_member',
    metadata: {}, items: { data: [{ id: 'si_1', price: { id: gold.stripe_price_id }, current_period_start: NOW - 13 * 86400, current_period_end: cpe }] } }, A.acct);
  let cm = (await sql`SELECT current_period_end FROM client_memberships WHERE stripe_subscription_id = ${subA}`).rows[0];
  assert(r.statusCode === 200 && cm.current_period_end && new Date(cm.current_period_end).getTime() === cpe * 1000, 'the renewal date is read from the subscription item, where newer Stripe versions keep it');
  const cpeOld = NOW + 9 * 86400;
  await fire('customer.subscription.updated', { id: subA, object: 'subscription', status: 'active', cancel_at_period_end: false, customer: 'cus_member',
    metadata: {}, current_period_end: cpeOld, items: { data: [{ id: 'si_1', price: { id: gold.stripe_price_id } }] } }, A.acct);
  cm = (await sql`SELECT current_period_end FROM client_memberships WHERE stripe_subscription_id = ${subA}`).rows[0];
  assert(new Date(cm.current_period_end).getTime() === cpeOld * 1000, 'and still from the subscription itself on older versions');

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[12] copy');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, '..', 'api', '_lib', 'membershipRevenue.js'), 'utf8');
  const strings = [...src.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)].map((m) => m[2]).filter((s) => /[a-z] [a-z]/i.test(s));
  assert(strings.length > 3 && strings.every((s) => !/[\u2013\u2014]/.test(s)), 'no em or en dashes in the wording');
  const allText = (await sql`SELECT number, notes, items::text AS items, activity::text AS activity FROM invoices WHERE source = 'membership' AND workspace_id = ANY(${[A.wid, C.wid, L.wid, P.wid]}::uuid[])`).rows
    .map((x) => `${x.number} ${x.notes} ${x.items} ${x.activity}`).join('\n');
  assert(!/[\u2013\u2014]/.test(allText) && !/anthropic|claude|openai|\bgpt\b/i.test(allText), 'nothing recorded on an invoice has a dash or names an AI vendor');

  // ── cleanup ──────────────────────────────────────────────────────
  await settle(400);
  outbound.answer('api.stripe.com', null);
  for (const wid of [A.wid, B.wid, L.wid, C.wid, D.wid, P.wid]) {
    await sql`DELETE FROM workspaces WHERE id = ${wid}`.catch(() => {});
  }
  for (const uid of cleanupUsers.filter(Boolean)) await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

run().catch((e) => { console.error(e); process.exit(1); });
