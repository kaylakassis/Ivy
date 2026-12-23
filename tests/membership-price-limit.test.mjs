// The new-business payment limit sees a membership's price.
//
// A business whose identity is not verified yet is limited in what it can
// take per payment ($500 by default). For a membership the checkout hands
// the payment provider a saved price, so the amount has to be passed along
// separately. The checkout did pass it, but never read it from the
// database, so the limit saw no amount: an unverified business could sell
// a membership at any price.
//
//   [1] unverified business: a $2,500 membership is refused, nothing
//       reaches the payment provider, and the buyer sees a plain message
//   [2] the same business can still sell one within the limit
//   [3] a verified business is not limited
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/membership-price-limit.test.mjs
process.env.STRIPE_SECRET_KEY = 'sk_test_membership_limit';
process.env.APP_URL ||= 'https://www.joinivy.ai';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { clearLimitsCache, PAYER_MESSAGE, LIMIT_CODE } from '../api/_lib/newBusinessLimits.js';
import checkout from '../api/memberships/checkout.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const HOST = 'www.joinivy.ai';

const sessions = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (/api\.stripe\.com\/v1\/checkout\/sessions$/.test(u) && (init.method || 'GET') === 'POST') {
    sessions.push({ acct: init.headers?.['Stripe-Account'] || null, body: Object.fromEntries(new URLSearchParams(String(init.body || ''))) });
    return json({ id: `cs_test_${sessions.length}`, url: `https://checkout.example/cs_${sessions.length}` });
  }
  return json({ id: 'x', data: [] });
};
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
let ipN = 1;
async function buy(biz, membershipId) {
  const res = mkRes();
  await checkout({ method: 'POST', url: '/api/memberships/checkout', query: {},
    body: { slug: biz.slug, membershipId, name: 'Casey Buyer', email: `buyer-${ipN}-${S}@example.com` },
    headers: { 'content-type': 'application/json', origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': `198.22.0.${ipN++}`, 'user-agent': 'LimitKit' } }, res);
  return res;
}

const users = [];
async function mkBiz(label, state) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`mpl-${label}-${S}@example.com`}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(uid);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const slug = `mpl-${label}-${S}`;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, ${`${label} Studio`}, ${slug})
    ON CONFLICT (workspace_id) DO UPDATE SET slug = ${slug}`;
  const acct = `acct_mpl_${label}_${S}`;
  await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, stripe_identity_state, currency, payment_provider)
    VALUES (${wid}, ${acct}, 'complete', ${state}, 'USD', 'stripe')`;
  const tier = (name, cents) => sql`INSERT INTO memberships (workspace_id, name, price_cents, interval, stripe_product_id, stripe_price_id, active)
    VALUES (${wid}, ${name}, ${cents}, 'month', ${`prod_${label}_${cents}`}, ${`price_${label}_${cents}`}, TRUE) RETURNING id`.then((r) => r.rows[0].id);
  return { wid, slug, acct, big: await tier('Platinum', 250000), small: await tier('Basic', 4900) };
}
const limitedPayments = (wid) => sql`SELECT (detail->>'amount_cents')::int AS cents FROM risk_events WHERE workspace_id = ${wid} AND kind = 'limited_payment'`.then((r) => r.rows.map((x) => x.cents));

async function run() {
  await ensureSchemaApplied();
  await sql`UPDATE app_settings SET new_business_limits = NULL WHERE id = 1`;
  clearLimitsCache();
  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] an unverified business, a $2,500 membership');
    const fresh = await mkBiz('fresh', 'unverified');
    let r = await buy(fresh, fresh.big);
    assert(r.statusCode === 403 && r.body?.code === LIMIT_CODE, `the checkout is refused (${r.statusCode} ${JSON.stringify(r.body).slice(0, 90)})`);
    assert(sessions.filter((s) => s.acct === fresh.acct).length === 0, 'nothing reaches the payment provider');
    assert(r.body?.error === PAYER_MESSAGE && !/[—–]/.test(PAYER_MESSAGE) && !/limit|verif/i.test(PAYER_MESSAGE), 'the buyer sees a plain message that does not explain the business\'s standing');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] the same business, a $49 membership');
    r = await buy(fresh, fresh.small);
    const mine = sessions.filter((s) => s.acct === fresh.acct);
    assert(r.statusCode === 200 && /^https:\/\/checkout\.example\//.test(r.body?.url || '') && mine.length === 1, `goes through (${r.statusCode})`);
    assert(mine[0]?.body.mode === 'subscription' && mine[0]?.body['line_items[0][price]'] === 'price_fresh_4900', 'as a subscription on the saved price');
    assert((await limitedPayments(fresh.wid)).join(',') === '4900', 'and counts $49 toward the daily total (it used to count nothing)');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] a verified business');
    const verified = await mkBiz('verified', 'verified');
    r = await buy(verified, verified.big);
    assert(r.statusCode === 200 && sessions.filter((s) => s.acct === verified.acct).length === 1, `can sell the $2,500 membership (${r.statusCode})`);
  } finally {
    for (const uid of users) await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
