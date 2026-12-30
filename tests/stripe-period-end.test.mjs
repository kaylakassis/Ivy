// Renewal dates on newer Stripe API versions.
//
// Stripe's 2025 API versions took current_period_end off the subscription
// and put it on the subscription ITEM, and moved invoice.subscription under
// invoice.parent. Which shape arrives depends on the Stripe account. Code
// that read only the old places got nothing on a newer account:
//
//   • the app's own plan billing stored no period end, and the access gate
//     reads "active with no period end" as NOT active: a paying owner was
//     shown the paywall;
//   • invoice.payment_succeeded / payment_failed found no subscription on
//     the invoice and did nothing (no renewal, no past-due state);
//   • members and program subscribers lost their renewal date.
//
// Real handlers against local Postgres; Stripe answered through
// outbound.answer. Every case is run for BOTH shapes.
//
//   [1] the two readers (subscriptionPeriodEnd, invoiceSubscriptionId)
//   [2] plan billing webhook: subscription events keep a paying owner in
//   [3] plan billing webhook: invoice events find their subscription
//   [4] plan billing: checkout, the after-checkout sync, the daily reconcile
//   [5] programs sold on a subscription
//   [6] memberships
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/stripe-period-end.test.mjs
import crypto from 'node:crypto';

process.env.STRIPE_SECRET_KEY = 'sk_test_period_end';
process.env.IVY_BILLING_WEBHOOK_SECRET = 'whsec_period_end';

const { outbound } = await import('./_lib/outbound.mjs');
const { ensureSchemaApplied } = await import('../api/_lib/ensureSchema.js');
const { sql } = await import('../api/_lib/db.js');
const { signSession } = await import('../api/_lib/auth.js');
const { isWorkspaceActive } = await import('../api/_lib/clientPortal.js');
const { ensureActiveWorkspace, evictWorkspaceGateCache } = await import('../api/_lib/workspaceGate.js');
const { subscriptionPeriodEnd, invoiceSubscriptionId } = await import('../api/_lib/stripe.js');
const { applySubscriptionState } = await import('../api/_lib/memberships.js');
const { applyProgramSubscription } = await import('../api/_lib/programs.js');
const { applyWorkspaceSubState } = await import('../api/cron/billing-reconcile.js');
const syncHandler = (await import('../api/billing/sync.js')).default;
const webhookHandler = (await import('../api/webhooks/billing.js')).default;

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const STAMP = Date.now();
const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;

// ── Stripe stand-in ──────────────────────────────────────────────────
const stripe = { subs: new Map(), sessions: new Map(), calls: [] };
outbound.answer('api.stripe.com', (url, init) => {
  const p = url.pathname.replace(/^\/v1/, '');
  stripe.calls.push(`${(init.method || 'GET').toUpperCase()} ${p}`);
  let m;
  if ((m = p.match(/^\/subscriptions\/([^/]+)$/))) {
    return stripe.subs.has(m[1]) ? { status: 200, body: stripe.subs.get(m[1]) } : { status: 404, body: { error: { message: 'No such subscription' } } };
  }
  if ((m = p.match(/^\/checkout\/sessions\/([^/]+)$/))) {
    return stripe.sessions.has(m[1]) ? { status: 200, body: stripe.sessions.get(m[1]) } : { status: 404, body: { error: { message: 'No such session' } } };
  }
  if (p === '/subscriptions') return { status: 200, body: { object: 'list', data: [], has_more: false } };
  return { status: 404, body: { error: { message: `not served by this test: ${p}` } } };
});

// The two shapes of one subscription. "old": the period on the
// subscription. "new": only on its item (as a test-mode account on
// 2025-11-17.clover really sends it).
const price = { id: 'price_plan', unit_amount: 4900, currency: 'usd', recurring: { interval: 'month' } };
function subOf(shape, { id, status = 'active', end, start = null, over = {}, priceObj = price }) {
  const item = { id: 'si_1', price: priceObj };
  const base = { id, object: 'subscription', status, cancel_at_period_end: false, customer: `cus_${id}`, metadata: {}, ...over };
  if (shape === 'old') return { ...base, current_period_start: start || end - 30 * DAY, current_period_end: end, items: { data: [item] } };
  return { ...base, items: { data: [{ ...item, current_period_start: start || end - 30 * DAY, current_period_end: end }] } };
}
function invoiceOf(shape, { subId, amountPaid = 4900, amountDue = 4900 }) {
  const base = { id: `in_${subId}_${shape}_${Math.random().toString(36).slice(2, 8)}`, object: 'invoice', currency: 'usd', amount_paid: amountPaid, amount_due: amountDue, next_payment_attempt: NOW + 3 * DAY };
  if (shape === 'old') return { ...base, subscription: subId };
  return { ...base, parent: { type: 'subscription_details', subscription_details: { metadata: {}, subscription: subId } } };
}

// ── request helpers ──────────────────────────────────────────────────
function mockRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { const key = k.toLowerCase(); if (key === 'set-cookie') { (this.headers[key] ||= []).push(v); } else { this.headers[key] = v; } },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s ?? this.body; return this; },
  };
}
let ipN = 0;
function req({ method = 'POST', body = {}, headers = {}, query = {} } = {}) {
  ipN++;
  return { method, url: '/test', query, body,
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', 'x-forwarded-for': `198.51.100.${(ipN % 200) + 10}`, ...headers } };
}
let evtN = 0;
async function fireBilling(type, object) {
  const payload = JSON.stringify({ id: `evt_pe_${STAMP}_${++evtN}`, type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.IVY_BILLING_WEBHOOK_SECRET).update(`${t}.${payload}`).digest('hex');
  const r = mockRes();
  await webhookHandler(req({ body: payload, headers: { 'stripe-signature': `t=${t},v1=${sig}` } }), r);
  return r;
}

// ── fixtures ─────────────────────────────────────────────────────────
const users = [];
async function mkOwner(label, cols = {}) {
  const email = `period-end-${label}-${STAMP}@example.com`;
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${email}, 'x', ${`${label} Owner`}, NOW()) RETURNING id`).rows[0].id;
  users.push(uid);
  const wid = (await sql`INSERT INTO workspaces (owner_id, subscription_status, trial_ends_at, onboarded_at, stripe_subscription_id, stripe_customer_id)
    VALUES (${uid}, ${cols.status || 'incomplete'}, NULL, NOW(), ${cols.subId || null}, ${cols.subId ? `cus_${cols.subId}` : null}) RETURNING id`).rows[0].id;
  return { uid, wid, email, cookie: `ivy_session=${signSession(uid)}`, user: { id: uid, email, user_type: 'regular' } };
}
const wsRow = (wid) => sql`SELECT subscription_status, trial_ends_at, subscription_period_end, stripe_subscription_id, subscription_past_due_since AS past_due_since, converted_at, cancel_at_period_end FROM workspaces WHERE id = ${wid}`.then((r) => r.rows[0]);
async function gateOpen(o) {
  evictWorkspaceGateCache(o.wid);
  const r = mockRes();
  const got = await ensureActiveWorkspace(o.user, req({ method: 'PATCH' }), r);
  return got === o.wid && r.statusCode === 200;
}
const sameTime = (ts, sec) => !!ts && new Date(ts).getTime() === sec * 1000;

async function run() {
  await ensureSchemaApplied();

  // ═════════════════════════════════════════════════════════════════
  console.log('\n[1] the two readers');
  {
    const end = NOW + 30 * DAY;
    assert(subscriptionPeriodEnd(subOf('old', { id: 's', end })) === end, 'older shape: the period end on the subscription');
    assert(subscriptionPeriodEnd(subOf('new', { id: 's', end })) === end, 'newer shape: the period end on its item');
    assert(subscriptionPeriodEnd({ current_period_end: end, items: { data: [{ current_period_end: end + 5 }] } }) === end, 'when both are there, the subscription\'s own value is used');
    assert(subscriptionPeriodEnd({ items: { data: [{ current_period_end: end }, { current_period_end: end + 7 * DAY }, {}] } }) === end + 7 * DAY, 'several items: the latest end');
    assert(subscriptionPeriodEnd({ items: { data: [{ current_period_end: String(end) }] } }) === end, 'a number sent as text is read');
    assert([null, undefined, {}, { items: {} }, { items: { data: [] } }, { current_period_end: 0 }, { current_period_end: 'soon' }, { items: { data: [{ current_period_end: null }] } }]
      .every((s) => subscriptionPeriodEnd(s) === null), 'no date anywhere reads as null, never as 0 or NaN');
    assert(invoiceSubscriptionId(invoiceOf('old', { subId: 'sub_o' })) === 'sub_o', 'older invoice: invoice.subscription');
    assert(invoiceSubscriptionId(invoiceOf('new', { subId: 'sub_n' })) === 'sub_n', 'newer invoice: invoice.parent.subscription_details.subscription');
    assert(invoiceSubscriptionId({ subscription: { id: 'sub_x' } }) === 'sub_x', 'an expanded subscription is read by its id');
    assert(invoiceSubscriptionId({ lines: { data: [{ parent: { subscription_item_details: { subscription: 'sub_l' } } }] } }) === 'sub_l', 'or from the invoice line');
    assert([null, {}, { parent: { type: 'quote_details' } }, { subscription: '' }].every((i) => invoiceSubscriptionId(i) === null), 'an invoice with no subscription reads as null');
  }

  for (const shape of ['old', 'new']) {
    const label = shape === 'old' ? 'older shape' : 'newer shape';

    // ═══════════════════════════════════════════════════════════════
    console.log(`\n[2] plan billing, subscription events (${label})`);
    const subId = `sub_pe_${shape}_${STAMP}`;
    const O = await mkOwner(`w-${shape}`, { subId, status: 'incomplete' });
    assert((await gateOpen(O)) === false, 'before paying: the paywall is up');
    const end1 = NOW + 30 * DAY;
    stripe.subs.set(subId, subOf(shape, { id: subId, end: end1, over: { metadata: { workspace_id: O.wid } } }));
    let r = await fireBilling('customer.subscription.updated', stripe.subs.get(subId));
    let w = await wsRow(O.wid);
    assert(r.statusCode === 200 && w.subscription_status === 'active', `the subscription event marks the plan active (${r.statusCode}, ${w.subscription_status})`);
    assert(sameTime(w.subscription_period_end, end1), `and stores when the paid period ends (${w.subscription_period_end ? new Date(w.subscription_period_end).toISOString() : 'nothing stored'})`);
    assert(isWorkspaceActive(w) === true && (await gateOpen(O)) === true, 'a paying owner is let in');
    // Auto-renew off: access runs to the period end.
    r = await fireBilling('customer.subscription.updated', { ...stripe.subs.get(subId), cancel_at_period_end: true });
    w = await wsRow(O.wid);
    assert(w.cancel_at_period_end === true && sameTime(w.subscription_period_end, end1) && (await gateOpen(O)) === true, 'auto-renew switched off keeps the date and the access');
    await fireBilling('customer.subscription.updated', stripe.subs.get(subId));

    // ═══════════════════════════════════════════════════════════════
    console.log(`\n[3] plan billing, invoice events (${label})`);
    // The renewal: Stripe's subscription now ends a month later.
    const end2 = end1 + 30 * DAY;
    stripe.subs.set(subId, subOf(shape, { id: subId, end: end2, over: { metadata: { workspace_id: O.wid } } }));
    // The stored date is about to lapse, as it would be on renewal day.
    await sql`UPDATE workspaces SET subscription_period_end = NOW() + INTERVAL '1 minute' WHERE id = ${O.wid}`;
    stripe.calls.length = 0;
    r = await fireBilling('invoice.payment_succeeded', invoiceOf(shape, { subId }));
    w = await wsRow(O.wid);
    assert(r.statusCode === 200 && stripe.calls.includes(`GET /subscriptions/${subId}`), `the renewal's invoice finds its subscription (${stripe.calls.join(', ') || 'Stripe was not asked'})`);
    assert(sameTime(w.subscription_period_end, end2) && w.subscription_status === 'active', 'and moves the paid period on a month');
    assert((await gateOpen(O)) === true, 'the owner stays in after renewal');
    // A failed renewal.
    stripe.subs.set(subId, subOf(shape, { id: subId, status: 'past_due', end: end2, over: { metadata: { workspace_id: O.wid } } }));
    r = await fireBilling('invoice.payment_failed', invoiceOf(shape, { subId, amountPaid: 0 }));
    w = await wsRow(O.wid);
    assert(r.statusCode === 200 && w.subscription_status === 'past_due' && !!w.past_due_since, `a failed payment is noticed: past due, with the clock started (${w.subscription_status})`);
    // Recovered.
    stripe.subs.set(subId, subOf(shape, { id: subId, end: end2, over: { metadata: { workspace_id: O.wid } } }));
    r = await fireBilling('invoice.payment_succeeded', invoiceOf(shape, { subId }));
    w = await wsRow(O.wid);
    assert(w.subscription_status === 'active' && !w.past_due_since && sameTime(w.subscription_period_end, end2), 'the payment that recovers it clears past due');
    // Heads-up before renewal: must not throw on either shape.
    r = await fireBilling('invoice.upcoming', invoiceOf(shape, { subId, amountPaid: 0 }));
    assert(r.statusCode === 200, 'the upcoming-renewal notice is handled');
    // An invoice for some other subscription changes nobody.
    stripe.subs.set(`sub_other_${shape}`, subOf(shape, { id: `sub_other_${shape}`, status: 'past_due', end: end2 }));
    await fireBilling('invoice.payment_failed', invoiceOf(shape, { subId: `sub_other_${shape}`, amountPaid: 0 }));
    assert((await wsRow(O.wid)).subscription_status === 'active', 'an invoice for a subscription that is not this owner\'s leaves them alone');
    await settle();

    // ═══════════════════════════════════════════════════════════════
    console.log(`\n[4] plan billing: checkout, sync and the daily reconcile (${label})`);
    const subC = `sub_pe_c_${shape}_${STAMP}`;
    const C = await mkOwner(`c-${shape}`);
    const endC = NOW + 30 * DAY;
    stripe.subs.set(subC, subOf(shape, { id: subC, end: endC, over: { metadata: { workspace_id: C.wid } } }));
    r = await fireBilling('checkout.session.completed', { id: `cs_pe_${shape}_${STAMP}`, object: 'checkout.session', mode: 'subscription',
      customer: `cus_${subC}`, subscription: subC, metadata: { workspace_id: C.wid }, client_reference_id: C.wid });
    w = await wsRow(C.wid);
    assert(r.statusCode === 200 && w.subscription_status === 'active' && sameTime(w.subscription_period_end, endC), `a finished checkout stores the period end (${w.subscription_status}, ${w.subscription_period_end ? 'date stored' : 'no date'})`);
    assert((await gateOpen(C)) === true, 'and opens the app');

    const subS = `sub_pe_s_${shape}_${STAMP}`;
    const S = await mkOwner(`s-${shape}`);
    const endS = NOW + 30 * DAY;
    stripe.subs.set(subS, subOf(shape, { id: subS, end: endS, over: { metadata: { workspace_id: S.wid } } }));
    stripe.sessions.set(`cs_sync_${shape}`, { id: `cs_sync_${shape}`, object: 'checkout.session', mode: 'subscription', customer: `cus_${subS}`,
      metadata: { workspace_id: S.wid }, subscription: stripe.subs.get(subS) });
    r = mockRes();
    await syncHandler(req({ body: { sessionId: `cs_sync_${shape}` }, headers: { cookie: S.cookie } }), r);
    w = await wsRow(S.wid);
    assert(r.statusCode === 200 && r.body?.synced === true && sameTime(w.subscription_period_end, endS), `the sync right after checkout stores it too (${r.statusCode} ${JSON.stringify(r.body)})`);
    assert((await gateOpen(S)) === true, 'so the owner is not shown the paywall on return from checkout');
    // A trial: the trial end, not the period end, decides access.
    const subT = `sub_pe_t_${shape}_${STAMP}`;
    const T = await mkOwner(`t-${shape}`, { subId: subT });
    const trialEnd = NOW + 14 * DAY;
    r = await fireBilling('customer.subscription.updated', subOf(shape, { id: subT, status: 'trialing', end: trialEnd, over: { trial_end: trialEnd, metadata: { workspace_id: T.wid } } }));
    w = await wsRow(T.wid);
    assert(w.subscription_status === 'trialing' && sameTime(w.trial_ends_at, trialEnd) && (await gateOpen(T)) === true, 'a trial is still read from trial_end, which did not move');

    const subR = `sub_pe_r_${shape}_${STAMP}`;
    const R = await mkOwner(`r-${shape}`, { subId: subR, status: 'active' });
    assert((await gateOpen(R)) === false, 'an active plan with no period end stored is NOT let in (why a missing date matters)');
    const endR = NOW + 12 * DAY;
    const applied = await applyWorkspaceSubState({ workspaceId: R.wid, sub: subOf(shape, { id: subR, end: endR }) });
    w = await wsRow(R.wid);
    assert(applied === 'applied' && sameTime(w.subscription_period_end, endR) && (await gateOpen(R)) === true, `the daily reconcile repairs it from Stripe (${applied})`);

    // ═══════════════════════════════════════════════════════════════
    console.log(`\n[5] a program sold on a subscription (${label})`);
    const program = (await sql`INSERT INTO programs (workspace_id, title, price_cents, billing) VALUES (${O.wid}, ${`Course ${shape}`}, 2900, 'month') RETURNING id`).rows[0].id;
    const client = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${O.wid}, 'Pat Program', ${`pe-prog-${shape}-${STAMP}@example.com`}, 'active') RETURNING id`).rows[0].id;
    const subP = `sub_pe_p_${shape}_${STAMP}`;
    const endP = NOW + 30 * DAY;
    const md = { purpose: 'program', workspace_id: O.wid, program_id: program, client_id: client };
    let pr = await applyProgramSubscription({ workspaceId: O.wid, sub: subOf(shape, { id: subP, end: endP, over: { metadata: md } }) });
    let e = (await sql`SELECT status, current_period_end, cancel_at_period_end FROM program_enrollments WHERE program_id = ${program} AND client_id = ${client}`).rows[0];
    assert(!!e && e.status === 'active' && sameTime(e.current_period_end, endP), `the enrollment knows when the paid period ends (${pr}, ${e?.current_period_end ? 'date stored' : 'no date'})`);
    pr = await applyProgramSubscription({ workspaceId: O.wid, sub: subOf(shape, { id: subP, end: endP, over: { metadata: md, cancel_at_period_end: true } }) });
    e = (await sql`SELECT status, current_period_end, cancel_at_period_end FROM program_enrollments WHERE program_id = ${program} AND client_id = ${client}`).rows[0];
    assert(e.cancel_at_period_end === true && sameTime(e.current_period_end, endP), 'a subscriber who cancels at period end keeps a date to show for "access until"');

    // ═══════════════════════════════════════════════════════════════
    console.log(`\n[6] a membership (${label})`);
    const tier = (await sql`INSERT INTO memberships (workspace_id, name, price_cents, interval, stripe_price_id) VALUES (${O.wid}, ${`Gold ${shape}`}, 4500, 'month', ${`price_gold_${shape}_${STAMP}`}) RETURNING id`).rows[0].id;
    const subM = `sub_pe_m_${shape}_${STAMP}`;
    const endM = NOW + 21 * DAY;
    const state = await applySubscriptionState({ workspaceId: O.wid, sub: subOf(shape, { id: subM, end: endM,
      priceObj: { id: `price_gold_${shape}_${STAMP}` }, over: { metadata: { purpose: 'membership', workspace_id: O.wid, membership_id: tier, client_id: client } } }) });
    const cm = (await sql`SELECT status, current_period_end FROM client_memberships WHERE stripe_subscription_id = ${subM}`).rows[0];
    assert(state === 'created' && cm?.status === 'active' && sameTime(cm.current_period_end, endM), `a new member's renewal date is stored (${state})`);
  }

  // ── cleanup ──────────────────────────────────────────────────────
  await settle(400);
  outbound.answer('api.stripe.com', null);
  await sql`DELETE FROM workspaces WHERE owner_id = ANY(${users}::uuid[])`.catch(() => {});
  await sql`DELETE FROM users WHERE id = ANY(${users}::uuid[])`.catch(() => {});

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}

run().catch((e) => { console.error(e); process.exit(1); });
