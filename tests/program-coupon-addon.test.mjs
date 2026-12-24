// A program's discount code does not discount the add-on package.
//
// A code is for the program. The payment provider can only apply a coupon
// to a whole checkout, so when the buyer also ticked the add-on package,
// the code discounted that too: a 100% code on a $49 program made a $600
// package free, and a 50% code took $300 off the package.
//
// The provider here totals a checkout the way the real one does: a coupon
// applies to every line.
//
//   [1] 100% code + add-on: the buyer pays the full add-on price
//   [2] 50% code + add-on: half off the program only
//   [3] a fixed-amount code larger than the program price never eats into
//       the add-on
//   [4] the sale still records the code and what it took off, once
//   [5] without the add-on, and for subscriptions, the code works through
//       the provider exactly as before
//   [6] the sales page shows the buyer the total they are charged
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/program-coupon-addon.test.mjs
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
process.env.STRIPE_SECRET_KEY = 'sk_test_coupon_addon';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_coupon_addon';
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.APP_URL ||= 'https://www.joinivy.ai';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import platformWebhook from '../api/webhooks/stripe-platform.js';
import programsIndex from '../api/programs/index.js';
import programById from '../api/programs/[id].js';
import programCheckout from '../api/programs/checkout.js';
import programCoupons from '../api/programs/coupons.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const T = `pca${S}`;

// ── The payment provider ──────────────────────────────────────────────
const coupons = {};                 // id -> { percent_off | amount_off }
const sessions = [];                // every checkout created, with its total
let seq = 0;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
function total(body) {
  let subtotal = 0; const lines = [];
  for (let i = 0; `line_items[${i}][quantity]` in body; i++) {
    const cents = Number(body[`line_items[${i}][price_data][unit_amount]`]) * Number(body[`line_items[${i}][quantity]`]);
    lines.push(cents); subtotal += cents;
  }
  const c = coupons[body['discounts[0][coupon]']];
  // A coupon applies to the whole checkout, every line.
  const discount = !c ? 0 : c.percent_off ? Math.round(subtotal * Number(c.percent_off) / 100) : Math.min(subtotal, Number(c.amount_off));
  return { lines, subtotal, discount, total: subtotal - discount };
}
globalThis.fetch = async (url, init = {}) => {
  const u = String(url); const method = (init.method || 'GET').toUpperCase();
  if (!/api\.stripe\.com/.test(u)) return json({ id: 'em' });
  const body = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {};
  if (/\/v1\/customers\?/.test(u) && method === 'GET') return json({ data: [] });
  if (/\/v1\/coupons$/.test(u) && method === 'POST') { const id = `co_${++seq}`; coupons[id] = body; return json({ id, ...body }); }
  if (/\/v1\/checkout\/sessions$/.test(u) && method === 'POST') {
    const t = total(body);
    const s = { id: `cs_test_pca_${++seq}_${S}`, body, ...t };
    sessions.push(s);
    return json({ id: s.id, url: `https://checkout.stripe.com/c/${seq}`, amount_subtotal: t.subtotal, amount_total: t.total });
  }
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
let ipN = 10;
const req = ({ method = 'GET', cookie, query = {}, body } = {}) => ({ method, url: '/t', query, body,
  headers: { 'content-type': 'application/json', host: HOST, origin: `https://${HOST}`, 'x-forwarded-for': `10.77.3.${ipN++ % 250}`, 'user-agent': 'test', ...(cookie ? { cookie } : {}) } });
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
let evtN = 0;
async function fire(type, object, acct) {
  const payload = JSON.stringify({ id: `evt_pca_${S}_${++evtN}`, type, account: acct, data: { object } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET).update(`${ts}.${payload}`).digest('hex');
  const res = mkRes();
  await platformWebhook({ method: 'POST', url: '/api/webhooks/stripe-platform', body: payload, headers: { 'stripe-signature': `t=${ts},v1=${sig}`, 'content-type': 'application/json' } }, res);
  return res;
}

const users = [];
async function run() {
  await ensureSchemaApplied();
  try {
    const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${`${T}-owner@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    users.push(u);
    const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
      VALUES (${u}, 'Coupon Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
    await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone) VALUES (${wid}, 'Coupon Studio', ${T}, 'America/New_York')
      ON CONFLICT (workspace_id) DO UPDATE SET biz_name = 'Coupon Studio'`;
    const acct = `acct_${T}`;
    await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, stripe_identity_state, currency) VALUES (${wid}, ${acct}, 'complete', 'verified', 'USD')`;
    const cookie = `ivy_session=${signSession(u)}`;
    const pkg = (await sql`INSERT INTO packages (workspace_id, name, session_count, price, expiry_days) VALUES (${wid}, 'Ten sessions', 10, 600, 180) RETURNING id`).rows[0].id;
    const mk = async (body) => {
      const r = await call(programsIndex, req({ method: 'POST', cookie, body }));
      if (r.statusCode !== 201 && r.statusCode !== 200) throw new Error(`program: ${r.statusCode} ${JSON.stringify(r.body)}`);
      await call(programById, req({ method: 'PATCH', cookie, query: { id: r.body.program.id }, body: { status: 'published' } }));
      return r.body.program;
    };
    const code = async (body) => {
      const r = await call(programCoupons, req({ method: 'POST', cookie, body }));
      if (r.statusCode !== 201) throw new Error(`coupon: ${r.statusCode} ${JSON.stringify(r.body)}`);
      return r.body.coupon;
    };
    const program = await mk({ title: `Starter course ${T}`, priceCents: 4900, bundleMode: 'addon', bundlePackageId: pkg });
    const free = await code({ code: `FREE${S % 100000}`, kind: 'percent', percentOff: 100 });
    const half = await code({ code: `HALF${S % 100000}`, kind: 'percent', percentOff: 50 });
    const big = await code({ code: `BIG${S % 100000}`, kind: 'amount', amountOffCents: 10000 });
    let n = 0;
    const buy = async (body) => {
      const r = await call(programCheckout, req({ method: 'POST', body: { programId: program.id, name: 'Bea Buyer', email: `${T}-b${++n}@example.com`, ...body } }));
      return { r, s: sessions.at(-1), email: `${T}-b${n}@example.com` };
    };

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] a 100% code with the $600 add-on');
    let { r, s, email } = await buy({ couponCode: free.code, addOn: true });
    assert(r.statusCode === 200 && r.body.couponApplied === true && r.body.addOn === true, `checkout created (${r.statusCode} ${JSON.stringify(r.body).slice(0, 90)})`);
    assert(s.total === 60000, `the buyer pays $600.00 for the package (was $0.00): $${(s.total / 100).toFixed(2)}`);
    assert(s.lines[0] === 0 && s.lines[1] === 60000, 'the program is free, the package is full price');
    assert(/100% off with code FREE/.test(s.body['line_items[0][price_data][product_data][description]'] || '') && !/[—–]/.test(s.body['line_items[0][price_data][product_data][description]']), 'and the payment page says the code was applied to the program');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] the sale records the code');
    const client = (await sql`SELECT id FROM clients WHERE workspace_id = ${wid} AND LOWER(email) = ${email}`).rows[0];
    const paid = { id: s.id, mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: s.total, total_details: { amount_discount: 0 }, payment_intent: `pi_${s.id}`,
      metadata: Object.fromEntries(Object.entries(s.body).filter(([k]) => k.startsWith('metadata[')).map(([k, v]) => [k.slice(9, -1), v])) };
    let w = await fire('checkout.session.completed', paid, acct);
    assert(w.body?.applied === 'program-purchase', `purchase fulfilled (${JSON.stringify(w.body).slice(0, 80)})`);
    const e = (await sql`SELECT price_cents, discount_cents, coupon_id FROM program_enrollments WHERE stripe_session_id = ${s.id}`).rows[0];
    assert(e?.coupon_id === free.id && e.discount_cents === 4900 && e.price_cents === 60000, `the enrolment shows the code, $49.00 off and $600.00 paid (${JSON.stringify(e)})`);
    await fire('checkout.session.completed', paid, acct);
    const used = (await sql`SELECT discount_cents FROM program_coupon_redemptions WHERE coupon_id = ${free.id}`).rows;
    assert(used.length === 1 && used[0].discount_cents === 4900, 'and the code counts as used once, even if the confirmation arrives twice');
    const granted = (await sql`SELECT credits_remaining FROM client_packages WHERE workspace_id = ${wid} AND client_id = ${client.id}`).rows;
    assert(granted.length === 1 && Number(granted[0].credits_remaining) === 10, 'the buyer gets the 10 sessions they paid for');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] a 50% code with the add-on');
    ({ r, s } = await buy({ couponCode: half.code, addOn: true }));
    assert(s.total === 2450 + 60000, `$24.50 for the program plus $600.00 for the package (was $324.50): $${(s.total / 100).toFixed(2)}`);
    assert(s.body['metadata[coupon_discount_cents]'] === '2450' && s.body['metadata[coupon_id]'] === half.id && !('discounts[0][coupon]' in s.body), 'the code is taken off the program line, with no checkout-wide coupon');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] a $100 code on a $49 program, with the add-on');
    ({ r, s } = await buy({ couponCode: big.code, addOn: true }));
    assert(s.total === 60000 && s.lines[0] === 0 && s.body['metadata[coupon_discount_cents]'] === '4900', `takes $49.00 off and no more: $${(s.total / 100).toFixed(2)}`);

    // ════════════════════════════════════════════════════════════════
    console.log('\n[5] everything else is unchanged');
    ({ r, s } = await buy({ couponCode: half.code }));
    assert(s.total === 2450 && !!s.body['discounts[0][coupon]'] && s.body['line_items[0][price_data][unit_amount]'] === '4900' && !('metadata[coupon_discount_cents]' in s.body), 'without the add-on the code goes through the provider as before ($24.50)');
    ({ r, s } = await buy({ addOn: true }));
    assert(s.total === 4900 + 60000 && !('discounts[0][coupon]' in s.body), 'the add-on with no code is full price for both');
    const monthly = await mk({ title: `Membership course ${T}`, priceCents: 2900, billing: 'month' });
    const sr = await call(programCheckout, req({ method: 'POST', body: { programId: monthly.id, name: 'Sub Buyer', email: `${T}-sub@example.com`, couponCode: half.code, addOn: true } }));
    s = sessions.at(-1);
    assert(sr.statusCode === 200 && s.body.mode === 'subscription' && !!s.body['discounts[0][coupon]'] && s.lines.length === 1 && s.body['line_items[0][price_data][unit_amount]'] === '2900', 'a subscription keeps the provider coupon (it has no add-on)');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[6] the sales page shows the same total');
    const page = readFileSync(new URL('../src/features/programs/PublicProgram.jsx', import.meta.url), 'utf8');
    const offLine = page.split('\n').find((l) => /^\s*const off = coupon \?/.test(l)) || '';
    assert(/Math\.min\(program\.priceCents,/.test(offLine) && /program\.priceCents \* coupon\.percentOff/.test(offLine) && !/subtotal/.test(offLine), 'the discount shown to the buyer is worked out on the program price only');
  } finally {
    for (const id of users) await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
