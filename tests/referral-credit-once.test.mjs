// A referral's free week is credited once, even when the first try times out.
//
// The reward is an account credit applied at the payment provider. If the
// provider applied it but the answer never arrived (a timeout), Ivy rolls
// its own record back and tries again on the next sweep. The second try
// carried nothing to tie it to the first, so the provider credited a
// second free week.
//
// The provider here behaves like the real one: a request with a key it has
// seen before returns the first result and does nothing new.
//
//   [1] the credit is applied, the answer is lost, the sweep retries:
//       one credit, not two
//   [2] two different referrals still earn two credits
//   [3] a refusal (nothing applied) followed by a retry credits once
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/referral-credit-once.test.mjs
process.env.STRIPE_SECRET_KEY = 'sk_test_referral_once';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import {
  setCode, recordReferralSignup, markReferralConverted, grantPendingReferralCredits, getReferralStats, REWARD_CENTS,
} from '../api/_lib/referrals.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();

// The payment provider: what each customer has actually been credited.
const credited = {};              // customer -> cents
const seenKeys = new Map();       // idempotency key -> first result
let mode = 'ok';                  // 'ok' | 'applied-then-lost' | 'refused'
const requests = [];
globalThis.fetch = async (url, init = {}) => {
  const m = String(url).match(/\/v1\/customers\/([^/]+)\/balance_transactions$/);
  if (!m) return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  const customer = decodeURIComponent(m[1]);
  const key = init.headers?.['Idempotency-Key'] || null;
  requests.push({ customer, key });
  const reply = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (mode === 'refused') return reply({ error: { message: 'temporarily unavailable' } }, 503);
  if (key && seenKeys.has(key)) return reply(seenKeys.get(key));     // replay: nothing new happens
  const amount = Number(new URLSearchParams(String(init.body)).get('amount'));
  credited[customer] = (credited[customer] || 0) - amount;           // amount is negative = credit
  const result = { id: `cbtxn_${requests.length}`, object: 'customer_balance_transaction', amount };
  if (key) seenKeys.set(key, result);
  if (mode === 'applied-then-lost') throw Object.assign(new Error('fetch failed'), { name: 'TypeError' });
  return reply(result);
};

const users = [];
const mkUser = async (label) => {
  const id = (await sql`INSERT INTO users (email, password_hash, terms_version, terms_accepted_at)
    VALUES (${`rco-${label}-${S}@example.com`}, 'x', '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(id); return id;
};
async function mkReferrer(label) {
  const owner = await mkUser(label);
  const customer = `cus_rco_${label}_${S}`;
  await sql`INSERT INTO workspaces (owner_id, subscription_status, stripe_customer_id) VALUES (${owner}, 'active', ${customer})`;
  const code = `RCO-${label}-${S}`.toUpperCase().slice(0, 38);
  await setCode(owner, code);
  return { owner, customer, code };
}
async function refer(referrer, label) {
  const friend = await mkUser(label);
  await recordReferralSignup({ referredUserId: friend, rawCode: referrer.code });
  return friend;
}

async function run() {
  await ensureSchemaApplied();
  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] applied, answer lost, then retried');
    const a = await mkReferrer('a');
    const friend = await refer(a, 'a-friend');
    mode = 'applied-then-lost';
    await markReferralConverted(friend);
    assert(credited[a.customer] === REWARD_CENTS, 'the provider applied one free week (the answer never arrived)');
    let stats = await getReferralStats(a.owner);
    assert(stats.rewarded === 0, 'Ivy does not know that, and keeps the reward as still owed');
    mode = 'ok';
    const retry = await grantPendingReferralCredits(a.owner);
    assert(retry.granted === 1, 'the next sweep tries again and records the reward');
    assert(credited[a.customer] === REWARD_CENTS, `the owner has ONE free week of credit, not two (${credited[a.customer]} cents)`);
    const mine = requests.filter((r) => r.customer === a.customer);
    assert(mine.length === 2 && !!mine[0].key && mine[0].key === mine[1].key, 'both tries carried the same key, so the second changed nothing');
    stats = await getReferralStats(a.owner);
    assert(stats.rewarded === 1 && stats.rewarded_cents === REWARD_CENTS, 'and Ivy shows one reward');
    await grantPendingReferralCredits(a.owner);
    assert(credited[a.customer] === REWARD_CENTS && requests.filter((r) => r.customer === a.customer).length === 2, 'a later sweep asks for nothing more');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] two referrals, two credits');
    const second = await refer(a, 'a-friend2');
    await markReferralConverted(second);
    const keys = requests.filter((r) => r.customer === a.customer).map((r) => r.key);
    assert(credited[a.customer] === 2 * REWARD_CENTS && new Set(keys).size === 2, 'a second friend earns a second free week, under its own key');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] refused, then retried');
    const b = await mkReferrer('b');
    const bFriend = await refer(b, 'b-friend');
    mode = 'refused';
    await markReferralConverted(bFriend);
    assert(!credited[b.customer] && (await getReferralStats(b.owner)).rewarded === 0, 'nothing applied, nothing recorded');
    mode = 'ok';
    await grantPendingReferralCredits(b.owner);
    assert(credited[b.customer] === REWARD_CENTS && (await getReferralStats(b.owner)).rewarded === 1, 'the retry credits once');
  } finally {
    for (const id of users) await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
