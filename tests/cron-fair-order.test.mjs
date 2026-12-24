// The jobs that go through every business get to every business.
//
// Three scheduled jobs walk all businesses and stop when their time runs
// out: Ivy's own subscriber check (billing-reconcile), the membership
// check on owners' Stripe accounts (stripe-reconcile) and the assistant's
// nightly suggestions (ivy-agent). Each started again from the lowest
// workspace id on every run, so once there were more businesses than one
// run could cover, the same first ones were checked every day and the
// rest never.
//
// They now take the least recently checked first. For each job this test
// lets a run reach only FIVE businesses before its time is up, and checks:
//   - the first runs go to businesses never checked, five new ones each
//     time, none twice
//   - then the ones checked longest ago
//   - one that cannot be checked (Stripe refuses) is not retried ahead of
//     the others
//   - with time to spare, a run goes through everyone once and ends
//
// The clock is moved by the test (Date.now jumps an hour once a run has
// done five); the handlers are the real ones.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/cron-fair-order.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

process.env.CRON_SECRET = 'test-cron-secret';
process.env.STRIPE_SECRET_KEY = 'sk_test_fair_order';

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const PER_RUN = 5;

// ── the clock ───────────────────────────────────────────────
const realNow = Date.now.bind(Date);
let expired = false;
Date.now = () => realNow() + (expired ? 3600_000 : 0);
// For the job with no outside calls: time is up once the job's own file
// has looked at the clock this many times.
let clockLooks = 0, clockLooksAllowed = Infinity, watchFile = null;
const plainNow = Date.now;
Date.now = () => {
  if (watchFile && !expired && String(new Error().stack).includes(watchFile)) {
    clockLooks += 1;
    if (clockLooks > clockLooksAllowed) expired = true;
  }
  return plainNow();
};

// ── Stripe ──────────────────────────────────────────────────
const SUBS = new Map();          // subscription id -> object
const REFUSED_ACCOUNTS = new Set();
let fetchedSubs = [], listedAccounts = [], limit = Infinity;
const answer = (status, body) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body) });
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  const one = u.match(/\/v1\/subscriptions\/([^/?]+)/);
  if (one) {
    fetchedSubs.push(one[1]);
    if (fetchedSubs.length >= limit) expired = true;
    return SUBS.has(one[1]) ? answer(200, SUBS.get(one[1])) : answer(404, { error: { message: 'No such subscription' } });
  }
  if (/\/v1\/subscriptions\?/.test(u) && !/customer=/.test(u)) {
    const acct = opts.headers?.['Stripe-Account'] || null;
    listedAccounts.push(acct);
    if (listedAccounts.length >= limit) expired = true;
    if (REFUSED_ACCOUNTS.has(acct)) return answer(401, { error: { message: 'This account is no longer connected' } });
    return answer(200, { object: 'list', data: [], has_more: false });
  }
  if (/\/v1\/subscriptions\?/.test(u)) return answer(200, { object: 'list', data: [], has_more: false });
  return answer(404, { error: { message: 'not mocked' } });
};

const { default: billingHandler } = await import('../api/cron/billing-reconcile.js');
const { default: membershipHandler } = await import('../api/cron/stripe-reconcile.js');
const { default: agentHandler } = await import('../api/cron/ivy-agent.js');

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; }, writeHead(c) { this.statusCode = c; return this; } };
}
async function runJob(handler, { perRun = PER_RUN, file = null } = {}) {
  expired = false; fetchedSubs = []; listedAccounts = []; limit = perRun;
  watchFile = file; clockLooks = 0; clockLooksAllowed = file ? perRun : Infinity;
  const res = mockRes();
  await handler({ method: 'GET', url: '/test', query: {}, headers: { authorization: 'Bearer test-cron-secret' } }, res);
  expired = false; watchFile = null;
  return res;
}

const userIds = [];
async function mkWorkspace(tag, cols = {}) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at)
    VALUES (${`fair-${tag}-${S}@example.com`}, 'x', ${tag}, NOW()) RETURNING id`).rows[0].id;
  userIds.push(uid);
  return (await sql`
    INSERT INTO workspaces (owner_id, name, subscription_status, stripe_subscription_id, subscription_source, subscription_period_end)
    VALUES (${uid}, ${tag}, ${cols.status || 'active'}, ${cols.subId || null}, 'stripe', NOW() + INTERVAL '20 days')
    RETURNING id`).rows[0].id;
}
const sub = (id, status) => ({ id, status, current_period_end: Math.floor(realNow() / 1000) + 20 * 86400, trial_end: null, customer: null,
  items: { data: [{ price: { id: 'price_x', unit_amount: 899, currency: 'usd' } }] } });
const uniq = (a) => new Set(a).size === a.length;

async function run() {
  await ensureSchemaApplied();

  // ── [1] Ivy's own subscribers ────────────────────────────
  console.log('\n[1] billing-reconcile: Ivy\'s own subscribers');
  const A = [], B = [];
  for (let i = 0; i < 12; i++) {
    const id = `sub_fair_a${i}_${S}`;
    // eslint-disable-next-line no-await-in-loop
    A.push({ sub: id, ws: await mkWorkspace(`bill-a${i}`, { subId: id }) });
    if (i !== 3) SUBS.set(id, sub(id, i === 7 ? 'canceled' : 'active'));   // a3: Stripe does not know it
  }
  for (let i = 0; i < 3; i++) {
    const id = `sub_fair_b${i}_${S}`;
    // eslint-disable-next-line no-await-in-loop
    B.push({ sub: id, ws: await mkWorkspace(`bill-b${i}`, { subId: id }) });
    SUBS.set(id, sub(id, 'active'));
  }
  const aSubs = new Set(A.map((x) => x.sub)), bSubs = new Set(B.map((x) => x.sub));
  const mine = [...A, ...B].map((x) => x.ws);
  // Everyone else was checked a moment ago; set B two days ago; set A never.
  await sql`UPDATE workspaces SET billing_reconciled_at = NOW() WHERE stripe_subscription_id IS NOT NULL AND id <> ALL(${mine}::uuid[])`;
  await sql`UPDATE workspaces SET billing_reconciled_at = NOW() - INTERVAL '2 days' WHERE id = ANY(${B.map((x) => x.ws)}::uuid[])`;

  let r = await runJob(billingHandler);
  const run1 = [...fetchedSubs];
  assert(r.statusCode === 200 && r.body.terminatedBy === 'deadline' && r.body.scanned === PER_RUN, `a run that reaches ${PER_RUN} businesses stops there (${JSON.stringify({ scanned: r.body?.scanned, by: r.body?.terminatedBy })})`);
  assert(run1.length === PER_RUN && run1.every((s) => aSubs.has(s)), `the first run goes to businesses never checked (${run1.filter((s) => aSubs.has(s)).length} of ${run1.length})`);
  r = await runJob(billingHandler);
  const run2 = [...fetchedSubs];
  assert(run2.length === PER_RUN && run2.every((s) => aSubs.has(s)) && run2.every((s) => !run1.includes(s)), `the second run goes to ${PER_RUN} different ones, not the same ${PER_RUN} again (${run2.filter((s) => run1.includes(s)).length} repeated)`);
  r = await runJob(billingHandler);
  const run3 = [...fetchedSubs];
  const allThree = [...run1, ...run2, ...run3];
  assert(A.every((x) => allThree.includes(x.sub)), `after three runs every never-checked business has been checked (${A.filter((x) => allThree.includes(x.sub)).length} of ${A.length})`);
  assert(run3.filter((s) => bSubs.has(s)).length === 3 && run3.filter((s) => aSubs.has(s)).length === 2, 'the third run finishes those, then takes the ones checked longest ago');
  assert(uniq(allThree), 'and nobody was checked twice along the way');
  assert(allThree.includes(A[3].sub) && allThree.filter((s) => s === A[3].sub).length === 1, 'a subscription Stripe does not know was tried once and did not hold the others back');
  const st = (await sql`SELECT subscription_status FROM workspaces WHERE id = ${A[7].ws}`).rows[0].subscription_status;
  assert(st === 'cancelled', `the check itself still works: a plan cancelled at Stripe is marked cancelled (${st})`);
  const stamped = (await sql`SELECT COUNT(*)::int AS n FROM workspaces WHERE id = ANY(${mine}::uuid[]) AND billing_reconciled_at > NOW() - INTERVAL '5 minutes'`).rows[0].n;
  assert(stamped === mine.length, `each one is stamped as checked (${stamped} of ${mine.length})`);
  // With time to spare: everyone once, then it ends.
  const eligible = (await sql`SELECT COUNT(*)::int AS n FROM workspaces WHERE stripe_subscription_id IS NOT NULL AND COALESCE(subscription_source, 'stripe') <> 'apple'`).rows[0].n;
  r = await runJob(billingHandler, { perRun: Infinity });
  assert(r.body.terminatedBy === 'empty' && r.body.scanned === eligible && uniq(fetchedSubs), `with time to spare a run checks everyone once and ends (${r.body.scanned} of ${eligible}, ${r.body.terminatedBy})`);

  // ── [2] memberships on owners' Stripe accounts ───────────
  console.log('\n[2] stripe-reconcile: memberships on owners\' Stripe accounts');
  const A2 = [], B2 = [];
  for (let i = 0; i < 15; i++) {
    const acct = `acct_fair_${i}_${S}`;
    // eslint-disable-next-line no-await-in-loop
    const ws = await mkWorkspace(`mem-${i}`);
    // eslint-disable-next-line no-await-in-loop
    await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id) VALUES (${ws}, ${acct})
              ON CONFLICT (workspace_id) DO UPDATE SET stripe_connect_user_id = EXCLUDED.stripe_connect_user_id`;
    (i < 12 ? A2 : B2).push({ acct, ws });
  }
  REFUSED_ACCOUNTS.add(A2[4].acct);
  const a2 = new Set(A2.map((x) => x.acct)), b2 = new Set(B2.map((x) => x.acct));
  const mine2 = [...A2, ...B2].map((x) => x.ws);
  await sql`UPDATE finance_settings SET stripe_reconciled_at = NOW() WHERE workspace_id <> ALL(${mine2}::uuid[])`;
  await sql`UPDATE finance_settings SET stripe_reconciled_at = NOW() - INTERVAL '2 days' WHERE workspace_id = ANY(${B2.map((x) => x.ws)}::uuid[])`;

  r = await runJob(membershipHandler);
  const m1 = [...listedAccounts];
  assert(r.statusCode === 200 && r.body.terminatedBy === 'deadline' && r.body.workspaces === PER_RUN, `a run that reaches ${PER_RUN} businesses stops there (${JSON.stringify({ workspaces: r.body?.workspaces, by: r.body?.terminatedBy })})`);
  assert(m1.length === PER_RUN && m1.every((x) => a2.has(x)), `the first run goes to businesses never checked (${m1.filter((x) => a2.has(x)).length} of ${m1.length})`);
  r = await runJob(membershipHandler);
  const m2 = [...listedAccounts];
  assert(m2.length === PER_RUN && m2.every((x) => a2.has(x)) && m2.every((x) => !m1.includes(x)), `the second run goes to ${PER_RUN} different ones (${m2.filter((x) => m1.includes(x)).length} repeated)`);
  r = await runJob(membershipHandler);
  const m3 = [...listedAccounts];
  const mAll = [...m1, ...m2, ...m3];
  assert(A2.every((x) => mAll.includes(x.acct)), `after three runs every never-checked business has been checked (${A2.filter((x) => mAll.includes(x.acct)).length} of ${A2.length})`);
  assert(m3.filter((x) => b2.has(x)).length === 3 && m3.filter((x) => a2.has(x)).length === 2, 'the third run finishes those, then takes the ones checked longest ago');
  assert(uniq(mAll), 'and nobody was checked twice along the way');
  assert(mAll.filter((x) => x === A2[4].acct).length === 1, 'an account Stripe refuses was tried once and did not hold the others back');
  const eligible2 = (await sql`SELECT COUNT(*)::int AS n FROM finance_settings WHERE stripe_connect_user_id IS NOT NULL OR stripe_secret_encrypted IS NOT NULL`).rows[0].n;
  r = await runJob(membershipHandler, { perRun: Infinity });
  assert(r.body.terminatedBy === 'empty' && r.body.workspaces === eligible2, `with time to spare a run checks everyone once and ends (${r.body.workspaces} of ${eligible2}, ${r.body.terminatedBy})`);

  // ── [3] the assistant's nightly suggestions ──────────────
  console.log('\n[3] ivy-agent: nightly suggestions');
  const A3 = [], B3 = [];
  for (let i = 0; i < 15; i++) {
    // eslint-disable-next-line no-await-in-loop
    const ws = await mkWorkspace(`agent-${i}`);
    // eslint-disable-next-line no-await-in-loop
    await sql`INSERT INTO invoices (workspace_id, number, status, total, due_date) VALUES (${ws}, ${`F-${i}-${S}`}, 'overdue', 120, CURRENT_DATE - 9)`;
    (i < 12 ? A3 : B3).push(ws);
  }
  const mine3 = [...A3, ...B3];
  await sql`UPDATE workspaces SET ivy_agent_ran_at = NOW() WHERE id <> ALL(${mine3}::uuid[])`;
  await sql`UPDATE workspaces SET ivy_agent_ran_at = NOW() - INTERVAL '2 days' WHERE id = ANY(${B3}::uuid[])`;
  const suggested = async (ids) => (await sql`SELECT DISTINCT workspace_id FROM ivy_suggestions WHERE workspace_id = ANY(${ids}::uuid[]) AND kind = 'overdue_invoices'`).rows.map((x) => x.workspace_id);

  r = await runJob(agentHandler, { file: 'cron/ivy-agent.js' });
  const n1 = r.body?.scanned;
  let got = await suggested(A3);
  assert(r.statusCode === 200 && r.body.complete === false && n1 >= 1 && n1 < 12, `a run cut short reaches only some businesses (${n1})`);
  assert(got.length === n1 && r.body.created === n1, `all of them businesses never run before, each given its suggestion (${got.length} of ${n1})`);
  r = await runJob(agentHandler, { file: 'cron/ivy-agent.js' });
  const n2 = r.body?.scanned;
  got = await suggested(A3);
  assert(got.length === n1 + n2 && r.body.created === n2, `the next run reaches ${n2} more, not the same ones again (${got.length} with a suggestion after two runs)`);
  let runs = 2;
  while ((await suggested(mine3)).length < mine3.length && runs < 10) {
    // eslint-disable-next-line no-await-in-loop
    await runJob(agentHandler, { file: 'cron/ivy-agent.js' });
    runs += 1;
  }
  got = await suggested(mine3);
  assert(got.length === mine3.length, `every business gets its turn (${got.length} of ${mine3.length} after ${runs} short runs)`);
  assert(runs <= Math.ceil(mine3.length / Math.max(1, Math.min(n1, n2))) + 1, `without wasted runs (${runs})`);
  const eligible3 = (await sql`SELECT COUNT(*)::int AS n FROM workspaces WHERE subscription_status IN ('trialing','active','past_due')`).rows[0].n;
  r = await runJob(agentHandler, { perRun: Infinity });
  assert(r.body.complete === true && r.body.scanned === eligible3, `with time to spare a run goes through everyone once and ends (${r.body.scanned} of ${eligible3})`);

  Date.now = realNow;
  for (const id of userIds) await sql`DELETE FROM users WHERE id = ${id}`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
