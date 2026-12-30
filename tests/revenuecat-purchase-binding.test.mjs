// RevenueCat events are tied to the purchase the workspace holds.
//
// A workspace counts as "identified" as soon as its owner has opened the
// iPhone app, and until now every event filed under its id was then
// applied, whatever Apple purchase the event was about. The workspace id is
// not a secret and anyone can attach a purchase of their own to it through
// the RevenueCat SDK, so a stranger's purchase lapsing cancelled the owner's
// own paid plan, and a stranger's purchase could take the place of the
// owner's. A sandbox (test) purchase could also move a business that pays
// on the web over to "Apple", and then close its plan when the test
// purchase lapsed minutes later.
//
//   [1] first purchase, renewal, cancel, lapse: same purchase, all applied
//   [2] another purchase's EXPIRATION / CANCELLATION / BILLING_ISSUE: ignored
//   [3] another purchase cannot take the place of one that is still running
//   [4] ... nor while Apple is still retrying the card (past due)
//   [5] once the stored purchase has ended, a new one is taken up
//       (bought again with another Apple ID, or restored onto this workspace)
//   [6] events with no purchase id behave as before
//   [7] a sandbox purchase never touches a workspace that pays on the web
//   [8] App Review: a sandbox purchase still unlocks an identified workspace
//
// Run: node --import ./tests/bootstrap.mjs ./tests/revenuecat-purchase-binding.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';

const SECRET = 'rc_purchase_binding_secret_long_enough';
process.env.REVENUECAT_WEBHOOK_SECRET = SECRET;
delete process.env.REVENUECAT_BLOCK_SANDBOX;
delete process.env.STRIPE_SECRET_KEY;

const { default: rcHandler } = await import('../api/billing/revenuecat-webhook.js');

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; },
    end(s) { this.body = s; return this; },
  };
}
const TAG = `rcp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
let n = 0;
const DAY = 86400000;
async function send(type, wid, extra = {}) {
  const event = {
    id: `${TAG}-evt-${++n}`, type, app_user_id: wid, product_id: 'ivy_weekly', period_type: 'NORMAL',
    environment: 'PRODUCTION', expiration_at_ms: Date.now() + 7 * DAY, ...extra,
  };
  const res = mkRes();
  await rcHandler({
    method: 'POST', url: '/api/billing/revenuecat-webhook', body: JSON.stringify({ event }),
    headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
  }, res);
  return res;
}
const row = async (wid) => (await sql`
  SELECT subscription_status AS status, subscription_source AS source, apple_original_transaction_id AS txn,
         subscription_period_end AS period_end, cancel_at_period_end AS cancelling, converted_at
    FROM workspaces WHERE id = ${wid}`).rows[0];
const flagged = async () => (await sql`
  SELECT COUNT(*)::int AS c FROM webhook_failures
   WHERE source = 'revenuecat' AND event_type = 'other_purchase' AND message LIKE ${'%' + TAG + '%'}`).rows[0].c;

const users = [];
// A workspace whose owner has opened the iPhone app (identified).
async function mkWorkspace(label, cols = {}) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, terms_version, terms_accepted_at)
    VALUES (${`${TAG}-${label}@test.local`}, 'x', ${label}, 'v1', NOW()) RETURNING id`).rows[0].id;
  users.push(uid);
  const wid = (await sql`INSERT INTO workspaces (owner_id, subscription_status) VALUES (${uid}, 'incomplete') RETURNING id`).rows[0].id;
  await sql`UPDATE workspaces SET revenuecat_user_id = id WHERE id = ${wid}`;
  if (cols.stripe) {
    await sql`UPDATE workspaces SET subscription_status = 'active', subscription_source = 'stripe', stripe_customer_id = ${`cus_${TAG}`},
      subscription_period_end = NOW() + INTERVAL '20 days' WHERE id = ${wid}`;
  }
  return wid;
}
const MINE = `${TAG}-txn-owner`;
const THEIRS = `${TAG}-txn-stranger`;

try {
  await ensureSchemaApplied();

  console.log('\n[1] the owner\'s own purchase, start to finish');
  const a = await mkWorkspace('a');
  let r = await send('INITIAL_PURCHASE', a, { original_transaction_id: MINE });
  let s = await row(a);
  assert(r.body?.status === 'active' && s.status === 'active' && s.source === 'apple' && s.txn === MINE, `first purchase applies and is remembered (${JSON.stringify(r.body)})`);
  r = await send('RENEWAL', a, { original_transaction_id: MINE, expiration_at_ms: Date.now() + 14 * DAY });
  assert(r.body?.status === 'active' && new Date((await row(a)).period_end).getTime() > Date.now() + 13 * DAY, 'its renewal extends the period');
  r = await send('CANCELLATION', a, { original_transaction_id: MINE, expiration_at_ms: Date.now() + 14 * DAY });
  assert((await row(a)).cancelling === true && (await row(a)).status === 'active', 'its cancellation is remembered, access kept to the period end');
  r = await send('UNCANCELLATION', a, { original_transaction_id: MINE, expiration_at_ms: Date.now() + 14 * DAY });
  assert((await row(a)).cancelling === false, 'and turning renewal back on is too');

  console.log('\n[2] events about somebody else\'s purchase do not end the owner\'s plan');
  const before = await flagged();
  r = await send('EXPIRATION', a, { original_transaction_id: THEIRS, expiration_at_ms: Date.now() - 1000 });
  s = await row(a);
  assert(r.statusCode === 200 && r.body?.ignored === 'different purchase', `a stranger's EXPIRATION is acknowledged and ignored (${JSON.stringify(r.body)})`);
  assert(s.status === 'active' && new Date(s.period_end).getTime() > Date.now() + 13 * DAY && s.txn === MINE, `the owner is still active to their own period end (${s.status})`);
  r = await send('CANCELLATION', a, { original_transaction_id: THEIRS, expiration_at_ms: Date.now() - 1000 });
  s = await row(a);
  assert(s.status === 'active' && s.cancelling === false, `a stranger's CANCELLATION changes nothing (${s.status}, cancelling ${s.cancelling})`);
  r = await send('BILLING_ISSUE', a, { original_transaction_id: THEIRS });
  assert((await row(a)).status === 'active', `a stranger's BILLING_ISSUE does not start dunning (${(await row(a)).status})`);
  assert((await flagged()) === before + 3, 'each one is recorded for the operator');

  console.log('\n[3] another purchase cannot take the place of one that is running');
  r = await send('INITIAL_PURCHASE', a, { original_transaction_id: THEIRS, expiration_at_ms: Date.now() + 3 * 60 * 1000, environment: 'SANDBOX' });
  s = await row(a);
  assert(s.txn === MINE && new Date(s.period_end).getTime() > Date.now() + 13 * DAY, `a test purchase filed under this workspace is not taken up (holds ${s.txn === MINE ? 'own' : 'the stranger\'s'} purchase)`);
  r = await send('RENEWAL', a, { original_transaction_id: THEIRS, expiration_at_ms: Date.now() + 2 * DAY });
  s = await row(a);
  assert(r.body?.ignored === 'different purchase' && s.txn === MINE && new Date(s.period_end).getTime() > Date.now() + 13 * DAY, 'nor is a real one: the stored purchase and its period stand');
  r = await send('RENEWAL', a, { original_transaction_id: MINE, expiration_at_ms: Date.now() + 21 * DAY });
  assert(r.body?.status === 'active' && new Date((await row(a)).period_end).getTime() > Date.now() + 20 * DAY, 'the owner\'s own renewal still applies afterwards');

  console.log('\n[4] while Apple is retrying the card');
  r = await send('BILLING_ISSUE', a, { original_transaction_id: MINE, expiration_at_ms: Date.now() - 1000 });
  assert((await row(a)).status === 'past_due', 'the owner\'s own BILLING_ISSUE → past due');
  r = await send('INITIAL_PURCHASE', a, { original_transaction_id: THEIRS });
  assert(r.body?.ignored === 'different purchase' && (await row(a)).txn === MINE && (await row(a)).status === 'past_due', 'another purchase still cannot take its place');
  r = await send('RENEWAL', a, { original_transaction_id: MINE });
  assert((await row(a)).status === 'active', 'and the owner\'s recovered payment brings it back');

  console.log('\n[5] after the stored purchase has ended');
  r = await send('EXPIRATION', a, { original_transaction_id: MINE, expiration_at_ms: Date.now() - 1000 });
  assert((await row(a)).status === 'cancelled', 'the owner\'s own EXPIRATION ends the plan');
  r = await send('EXPIRATION', a, { original_transaction_id: THEIRS, expiration_at_ms: Date.now() - 1000 });
  assert(r.body?.ignored === 'different purchase' && (await row(a)).txn === MINE, 'a stranger\'s EXPIRATION is still not this workspace\'s business');
  const NEWID = `${TAG}-txn-new-apple-id`;
  r = await send('INITIAL_PURCHASE', a, { original_transaction_id: NEWID });
  s = await row(a);
  assert(r.body?.status === 'active' && s.status === 'active' && s.txn === NEWID, `buying again with another Apple ID works (${JSON.stringify(r.body)})`);
  // Restore: a purchase moved onto a workspace that held an older, ended one
  // shows up as that purchase's next RENEWAL.
  const b = await mkWorkspace('b');
  await send('INITIAL_PURCHASE', b, { original_transaction_id: `${TAG}-txn-old` });
  await send('EXPIRATION', b, { original_transaction_id: `${TAG}-txn-old`, expiration_at_ms: Date.now() - 1000 });
  r = await send('RENEWAL', b, { original_transaction_id: `${TAG}-txn-restored` });
  s = await row(b);
  assert(r.body?.status === 'active' && s.status === 'active' && s.txn === `${TAG}-txn-restored`, 'a restored purchase is taken up by its next renewal');
  // A period that ran out without an EXPIRATION arriving.
  const c = await mkWorkspace('c');
  await send('INITIAL_PURCHASE', c, { original_transaction_id: `${TAG}-txn-c1` });
  await sql`UPDATE workspaces SET subscription_period_end = NOW() - INTERVAL '1 hour' WHERE id = ${c}`;
  r = await send('INITIAL_PURCHASE', c, { original_transaction_id: `${TAG}-txn-c2` });
  assert(r.body?.status === 'active' && (await row(c)).txn === `${TAG}-txn-c2`, 'a purchase whose period has run out can be replaced too');

  console.log('\n[6] events that name no purchase');
  const d = await mkWorkspace('d');
  await send('INITIAL_PURCHASE', d, { original_transaction_id: `${TAG}-txn-d` });
  r = await send('RENEWAL', d, { expiration_at_ms: Date.now() + 9 * DAY });
  assert(r.body?.status === 'active' && (await row(d)).txn === `${TAG}-txn-d`, 'apply as before and keep the stored purchase');

  console.log('\n[7] a sandbox purchase and a workspace that pays on the web');
  const w = await mkWorkspace('web', { stripe: true });
  r = await send('INITIAL_PURCHASE', w, { original_transaction_id: `${TAG}-txn-sbx`, environment: 'SANDBOX', expiration_at_ms: Date.now() + 3 * 60 * 1000 });
  s = await row(w);
  assert(r.statusCode === 200 && s.source === 'stripe' && s.txn === null && new Date(s.period_end).getTime() > Date.now() + 19 * DAY,
    `the workspace stays on its web plan with its own period end (${s.source}, ${JSON.stringify(r.body)})`);
  r = await send('EXPIRATION', w, { original_transaction_id: `${TAG}-txn-sbx`, environment: 'SANDBOX', expiration_at_ms: Date.now() - 1000 });
  s = await row(w);
  assert(s.status === 'active' && s.source === 'stripe', `and the test purchase lapsing does not close it (${s.status})`);

  console.log('\n[8] App Review');
  const rv = await mkWorkspace('review');
  r = await send('INITIAL_PURCHASE', rv, { original_transaction_id: `${TAG}-txn-review`, environment: 'SANDBOX', expiration_at_ms: Date.now() + 5 * 60 * 1000 });
  s = await row(rv);
  assert(r.body?.status === 'active' && s.status === 'active' && s.converted_at === null, `a sandbox purchase unlocks an identified workspace, and is not a paid conversion (${JSON.stringify(r.body)})`);
  r = await send('RENEWAL', rv, { original_transaction_id: `${TAG}-txn-review`, environment: 'SANDBOX', expiration_at_ms: Date.now() + 10 * 60 * 1000 });
  assert(r.body?.status === 'active', 'its sandbox renewal applies');
  r = await send('EXPIRATION', rv, { original_transaction_id: `${TAG}-txn-review`, environment: 'SANDBOX', expiration_at_ms: Date.now() - 1000 });
  assert((await row(rv)).status === 'cancelled', 'and its lapse closes access again');
} catch (err) {
  console.error('Fatal:', err.message, err.stack);
  fail++;
} finally {
  await sql`DELETE FROM webhook_failures WHERE source = 'revenuecat' AND message LIKE ${'%' + TAG + '%'}`.catch(() => {});
  await sql`DELETE FROM webhook_event_dedup WHERE provider = 'revenuecat' AND event_id LIKE ${TAG + '%'}`.catch(() => {});
  for (const uid of users) {
    await sql`DELETE FROM workspaces WHERE owner_id = ${uid}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
}
console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
