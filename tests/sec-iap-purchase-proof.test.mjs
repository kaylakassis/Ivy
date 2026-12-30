// Which business an App Store purchase belongs to.
//
// App versions up to 1.0.7 file a purchase under the business's own id.
// That id is not a secret, and anyone can file a purchase of their own
// under it. From 1.0.8 the app asks the server, signed in as the owner,
// for a secret purchase id and files under that (api/_lib/iapIdentity.js).
//
//   [1] the newer app is given a secret id: per business, stable, never
//       the business's own id
//   [2] an older app keeps working until the owner has used a newer one
//       (or the old way is switched off); then it is told to update,
//       before any money moves
//   [3] a purchase under the secret id is applied; ids that match nothing
//       are acknowledged and ignored
//   [4] once a business has its secret id, a purchase filed under its
//       plain id is not applied and is raised for a person, once;
//       renewals of the purchase it already holds still apply
//   [5] the owner's own purchase (secret id) takes the place of an
//       unproven one that is still running
//   [6] an unproven purchase never stops or replaces a web plan
//   [7] IAP_LEGACY_IDS=off: no new purchase under a plain id, for anyone
//   [8] what the operator and the older app are told
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-iap-purchase-proof.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';

const SECRET = 'rc_purchase_proof_secret_long_enough';
process.env.REVENUECAT_WEBHOOK_SECRET = SECRET;
delete process.env.REVENUECAT_BLOCK_SANDBOX;
delete process.env.STRIPE_SECRET_KEY;
delete process.env.IAP_LEGACY_IDS;

const { default: rcHandler } = await import('../api/billing/revenuecat-webhook.js');
const { default: identifyHandler } = await import('../api/billing/iap-identify.js');
const { checkBillingIntegrity } = await import('../api/cron/ops-alerts.js');
const identity = await import('../api/_lib/iapIdentity.js').catch(() => null);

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
const TAG = `iap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const DAY = 86400000;
let n = 0;
async function send(type, appUserId, extra = {}) {
  const event = {
    id: `${TAG}-evt-${++n}`, type, app_user_id: appUserId, product_id: 'ivy_weekly', period_type: 'NORMAL',
    environment: 'PRODUCTION', expiration_at_ms: Date.now() + 7 * DAY, ...extra,
  };
  const res = mkRes();
  await rcHandler({
    method: 'POST', url: '/api/billing/revenuecat-webhook', body: JSON.stringify({ event }),
    headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
  }, res);
  return res;
}
const HOST = 'www.joinivy.ai';
// The app's identify call. `v2` is what 1.0.8 and later send.
async function identify(owner, { v2 = false } = {}) {
  const res = mkRes();
  await identifyHandler({
    method: 'POST', url: '/api/billing/iap-identify', query: {}, body: v2 ? { v: 2 } : {},
    headers: { host: HOST, origin: `https://${HOST}`, 'content-type': 'application/json', cookie: owner.cookie, 'x-client-platform': 'ios', 'x-forwarded-for': '198.18.40.9' },
  }, res);
  return res;
}
const row = async (wid) => (await sql`
  SELECT subscription_status AS status, subscription_source AS source, apple_original_transaction_id AS txn,
         stripe_subscription_id AS stripe_sub, cancel_at_period_end AS cancelling, to_jsonb(workspaces) AS all
    FROM workspaces WHERE id = ${wid}`).rows[0];
const cases = async (wid, kind = 'apple_unproven') => (await sql`
  SELECT kind, kept_ref, extra_ref, action, detail, resolved_at FROM billing_conflicts WHERE workspace_id = ${wid} AND kind = ${kind} ORDER BY created_at`).rows;
const notApplied = async () => (await sql`
  SELECT COUNT(*)::int AS c FROM webhook_failures
   WHERE source = 'revenuecat' AND event_type = 'unproven_purchase' AND message LIKE ${'%' + TAG + '%'}`).rows[0].c;

const users = [];
// A business whose owner has opened the iPhone app (older builds mark the
// business as theirs on every launch).
async function mkOwner(label, cols = {}) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`${TAG}-${label}@test.local`}, 'x', ${label}, NOW(), 'v1', NOW()) RETURNING id`).rows[0].id;
  users.push(uid);
  const wid = (await sql`INSERT INTO workspaces (owner_id, subscription_status, onboarded_at) VALUES (${uid}, 'incomplete', NOW()) RETURNING id`).rows[0].id;
  await sql`UPDATE workspaces SET revenuecat_user_id = id WHERE id = ${wid}`;
  const names = Object.keys(cols);
  if (names.length) await sql.query(`UPDATE workspaces SET ${names.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [wid, ...names.map((c) => cols[c])]);
  return { uid, wid, cookie: `ivy_session=${signSession(uid)}` };
}
const future = (days) => new Date(Date.now() + days * DAY);
const txn = (name) => `${TAG}-txn-${name}`;

try {
  await ensureSchemaApplied();

  console.log('\n[1] the newer app is given a secret purchase id');
  const A = await mkOwner('a');
  const B = await mkOwner('b');
  let r = await identify(A, { v2: true });
  const keyA = r.body?.appUserId;
  assert(r.statusCode === 200 && /^ivy_[0-9a-f]{40}$/.test(String(keyA)), `the answer is a long random id (${r.statusCode} ${String(keyA).slice(0, 12)})`);
  assert(keyA !== A.wid && !String(keyA).includes(A.wid), "it is not the business's own id and does not contain it");
  r = await identify(A, { v2: true });
  assert(r.body?.appUserId === keyA, 'asking again gives the same id');
  r = await identify(B, { v2: true });
  const keyB = r.body?.appUserId;
  assert(/^ivy_/.test(String(keyB)) && keyB !== keyA, 'another business gets a different one');
  const webSubId = `sub_${TAG}_web`;
  const W = await mkOwner('webpayer', { subscription_status: 'active', subscription_source: 'stripe', stripe_customer_id: `cus_${TAG}`, stripe_subscription_id: webSubId, subscription_period_end: future(20) });
  r = await identify(W, { v2: true });
  assert(r.statusCode === 409 && r.body?.code === 'billed_on_web' && !JSON.stringify(r.body).includes('ivy_'), `a web payer is still refused, and is not handed an id to buy under (${r.statusCode})`);

  console.log('\n[2] an older app');
  const C = await mkOwner('c');
  r = await identify(C);
  assert(r.statusCode === 200 && r.body?.appUserId === C.wid, 'an owner who has only ever used the older app is answered as before');
  r = await identify(A);
  assert(r.statusCode === 409 && r.body?.code === 'update_app' && /update Ivy/.test(r.body?.error || ''), `once the owner has used the newer app, the older one is told to update before it sells (${r.statusCode} ${r.body?.code})`);
  assert(!/[\u2013\u2014]/.test(r.body?.error || ''), 'in plain words, no long dashes');

  console.log('\n[3] a purchase under the secret id');
  r = await send('INITIAL_PURCHASE', keyA, { original_transaction_id: txn('a1') });
  let s = await row(A.wid);
  assert(r.body?.status === 'active' && s.status === 'active' && s.source === 'apple' && s.txn === txn('a1') && s.all.apple_txn_proof === 'key', `is applied to that business and marked as proven (${JSON.stringify(r.body)})`);
  r = await send('RENEWAL', keyA, { original_transaction_id: txn('a1'), expiration_at_ms: Date.now() + 14 * DAY });
  assert(r.body?.status === 'active' && new Date((await row(A.wid)).all.subscription_period_end).getTime() > Date.now() + 13 * DAY, 'its renewal extends the period');
  r = await send('RENEWAL', '$RCAnonymousID:0123456789abcdef', { original_transaction_id: txn('a1'), aliases: ['$RCAnonymousID:0123456789abcdef', keyA], expiration_at_ms: Date.now() + 21 * DAY });
  assert(r.body?.status === 'active' && new Date((await row(A.wid)).all.subscription_period_end).getTime() > Date.now() + 20 * DAY, 'an event that carries the secret id among the customer\'s other ids is applied too');
  r = await send('INITIAL_PURCHASE', `ivy_${'0'.repeat(40)}`, { original_transaction_id: txn('nobody') });
  assert(r.statusCode === 200 && r.body?.noop === 'no workspace', `an id of the right shape that belongs to nobody changes nothing (${JSON.stringify(r.body)})`);
  r = await send('INITIAL_PURCHASE', "not-an-id'; --", { original_transaction_id: txn('junk') });
  assert(r.statusCode === 200 && r.body?.noop === 'no workspace', `an id that is not an id at all is acknowledged, not an error (${r.statusCode} ${JSON.stringify(r.body)})`);

  console.log('\n[4] a purchase filed under the plain id of a business that has its secret id');
  // B has its secret id (section 1) and no purchase yet.
  const before = await notApplied();
  r = await send('INITIAL_PURCHASE', B.wid, { original_transaction_id: txn('stranger') });
  s = await row(B.wid);
  assert(r.statusCode === 200 && r.body?.ignored === 'unproven purchase' && s.status === 'incomplete' && s.txn === null, `it is acknowledged and not applied (${JSON.stringify(r.body)}, ${s.status})`);
  let open = await cases(B.wid);
  assert(open.length === 1 && open[0].extra_ref === `apple:${txn('stranger')}` && open[0].action === 'flagged' && !open[0].resolved_at, 'and raised for a person to look at');
  r = await send('RENEWAL', B.wid, { original_transaction_id: txn('stranger') });
  open = await cases(B.wid);
  assert((await row(B.wid)).status === 'incomplete' && open.length === 1 && await notApplied() === before + 2, 'its renewal is not applied either, and the case is raised once, not again');
  r = await send('INITIAL_PURCHASE', B.wid, { original_transaction_id: txn('stranger-test'), environment: 'SANDBOX' });
  assert((await row(B.wid)).status === 'incomplete' && (await cases(B.wid)).length === 1, 'a test purchase under the plain id is not applied and raises nothing');
  // A business that bought with the older app, then moved to the newer one:
  // the purchase it holds keeps renewing under the plain id.
  const D = await mkOwner('d');
  r = await send('INITIAL_PURCHASE', D.wid, { original_transaction_id: txn('d-old') });
  await sql`UPDATE workspaces SET apple_txn_proof = NULL WHERE id = ${D.wid}`.catch(() => {}); // as stored before proofs were recorded
  r = await identify(D, { v2: true });
  assert(r.statusCode === 200 && /^ivy_/.test(r.body?.appUserId || ''), 'an owner who already pays through Apple moves to the newer app');
  r = await send('RENEWAL', D.wid, { original_transaction_id: txn('d-old'), expiration_at_ms: Date.now() + 30 * DAY });
  s = await row(D.wid);
  assert(r.body?.status === 'active' && new Date(s.all.subscription_period_end).getTime() > Date.now() + 29 * DAY, `the purchase they already hold still renews under the plain id (${JSON.stringify(r.body)})`);
  r = await send('EXPIRATION', D.wid, { original_transaction_id: txn('other'), expiration_at_ms: Date.now() - 1000 });
  assert((await row(D.wid)).status === 'active', 'a lapse of some other purchase under the plain id does not end it');
  const keyD = (await sql`SELECT to_jsonb(workspaces)->>'iap_customer_key' AS k FROM workspaces WHERE id = ${D.wid}`).rows[0].k || `ivy_${'d'.repeat(40)}`;
  r = await send('RENEWAL', keyD, { original_transaction_id: txn('d-old'), expiration_at_ms: Date.now() + 37 * DAY });
  s = await row(D.wid);
  assert(r.body?.status === 'active' && s.all.apple_txn_proof === 'key', 'and after a restore in the newer app the same purchase arrives under the secret id and is marked proven');

  console.log('\n[5] the owner\'s own purchase takes the place of an unproven one');
  const E = await mkOwner('e', { subscription_status: 'trialing', trial_ends_at: future(10) });
  r = await send('INITIAL_PURCHASE', E.wid, { original_transaction_id: txn('e-stranger') });
  s = await row(E.wid);
  assert(s.status === 'active' && s.txn === txn('e-stranger') && s.all.apple_txn_proof === 'legacy', `with no secret id yet, a purchase under the plain id applies (older apps need it) and is marked unproven (${s.all.apple_txn_proof})`);
  const keyE = (await identify(E, { v2: true })).body?.appUserId;
  r = await send('INITIAL_PURCHASE', keyE, { original_transaction_id: txn('e-test'), environment: 'SANDBOX' });
  assert(r.body?.ignored === 'different purchase' && (await row(E.wid)).txn === txn('e-stranger'), 'a test purchase does not take a running purchase\'s place, proven or not');
  r = await send('INITIAL_PURCHASE', keyE, { original_transaction_id: txn('e-owner'), expiration_at_ms: Date.now() + 30 * DAY });
  s = await row(E.wid);
  assert(r.body?.status === 'active' && s.txn === txn('e-owner') && s.all.apple_txn_proof === 'key', `the owner's purchase from the newer app is taken up although the other is still running (${JSON.stringify(r.body)})`);
  r = await send('EXPIRATION', E.wid, { original_transaction_id: txn('e-stranger'), expiration_at_ms: Date.now() - 1000 });
  s = await row(E.wid);
  assert(s.status === 'active' && s.txn === txn('e-owner'), `and the unproven one lapsing afterwards changes nothing (${s.status})`);
  r = await send('INITIAL_PURCHASE', keyA, { original_transaction_id: txn('a2') });
  assert(r.body?.ignored === 'different purchase' && (await row(A.wid)).txn === txn('a1'), 'a second purchase does not take the place of a proven one that is still running');

  console.log('\n[6] an unproven purchase and a web plan');
  const webBefore = await row(W.wid);
  r = await send('INITIAL_PURCHASE', W.wid, { original_transaction_id: txn('w-stranger') });
  s = await row(W.wid);
  assert(r.statusCode === 200 && r.body?.ignored === 'unproven purchase', `it is acknowledged and not applied (${JSON.stringify(r.body)})`);
  assert(s.source === 'stripe' && s.status === 'active' && s.stripe_sub === webSubId && s.cancelling === false && s.txn === null
    && String(s.all.subscription_period_end) === String(webBefore.all.subscription_period_end), `the web plan is exactly as it was (${s.source}, ${s.status})`);
  assert((await cases(W.wid, 'apple_and_stripe')).length === 0, 'nothing was done to the web plan in its name');
  open = await cases(W.wid);
  assert(open.length === 1 && open[0].extra_ref === `apple:${txn('w-stranger')}`, 'and it is raised for a person');
  // No secret id at all (an owner who has only used the web and an older app).
  const X = await mkOwner('x', { subscription_status: 'active', subscription_source: 'stripe', stripe_customer_id: `cus_${TAG}x`, stripe_subscription_id: `sub_${TAG}_x`, subscription_period_end: future(20) });
  r = await send('INITIAL_PURCHASE', X.wid, { original_transaction_id: txn('x-stranger') });
  s = await row(X.wid);
  open = await cases(X.wid);
  assert(s.source === 'stripe' && s.status === 'active' && s.cancelling === false && open.length === 1 && open[0].kept_ref === `sub_${TAG}_x`, `the same for a business with no secret id: web plan untouched, case raised (${s.source}, ${open.length})`);
  // Renewal turned off on that purchase, with time left on it. This reads
  // as "still active", and applying it used to move the business to Apple
  // all the same, so that the lapse then closed it.
  r = await send('CANCELLATION', X.wid, { original_transaction_id: txn('x-stranger'), expiration_at_ms: Date.now() + 5 * DAY });
  s = await row(X.wid);
  assert(r.body?.ignored === 'unproven purchase' && s.source === 'stripe' && s.status === 'active' && s.cancelling === false && s.txn === null,
    `turning renewal off on it changes nothing either (${JSON.stringify(r.body)}, ${s.source}, cancelling ${s.cancelling})`);
  r = await send('BILLING_ISSUE', X.wid, { original_transaction_id: txn('x-stranger') });
  assert((await row(X.wid)).status === 'active' && (await row(X.wid)).source === 'stripe', 'nor does a failed payment on it');
  r = await send('EXPIRATION', X.wid, { original_transaction_id: txn('x-stranger'), expiration_at_ms: Date.now() - 1000 });
  s = await row(X.wid);
  assert(s.status === 'active' && s.source === 'stripe' && (await cases(X.wid)).length === 1, 'and its lapse does not end the web plan');

  console.log('\n[7] the old way switched off for everyone');
  process.env.IAP_LEGACY_IDS = 'off';
  const Y = await mkOwner('y');
  r = await identify(Y);
  assert(r.statusCode === 409 && r.body?.code === 'update_app', `an older app is told to update, whoever the owner is (${r.statusCode})`);
  r = await send('INITIAL_PURCHASE', Y.wid, { original_transaction_id: txn('y') });
  assert(r.body?.ignored === 'unproven purchase' && (await row(Y.wid)).status === 'incomplete' && (await cases(Y.wid)).length === 1, 'a new purchase under a plain id is not applied, and is raised');
  r = await send('RENEWAL', C.wid, { original_transaction_id: txn('c-none') });
  assert(r.body?.ignored === 'unproven purchase', 'nor one that arrives as a renewal the business never held');
  r = await send('RENEWAL', D.wid, { original_transaction_id: txn('d-old'), expiration_at_ms: Date.now() + 44 * DAY });
  assert(r.body?.status === 'active', 'a purchase a business already holds still renews');
  r = await identify(Y, { v2: true });
  const keyY = r.body?.appUserId;
  r = await send('INITIAL_PURCHASE', keyY, { original_transaction_id: txn('y-own') });
  assert(r.body?.status === 'active' && (await row(Y.wid)).status === 'active', 'and the newer app buys as normal');
  delete process.env.IAP_LEGACY_IDS;

  console.log('\n[8] what people are told');
  const alerts = await checkBillingIntegrity();
  const alert = alerts.find((a) => a.key === 'apple_unproven');
  assert(!!alert && /cannot prove who bought it/.test(alert.detail) && /was not applied/.test(alert.detail) && /RevenueCat/.test(alert.where), 'the operator alert says what happened in plain words, and where to look');
  const mineInDouble = (alerts.find((a) => a.key === 'billing_conflicts')?.detail || '').includes(TAG);
  assert(!mineInDouble, 'it is its own alert, not mixed into the double-billing one');
  await sql`UPDATE billing_conflicts SET created_at = NOW() - INTERVAL '4 days' WHERE kind = 'apple_unproven' AND extra_ref LIKE ${'apple:' + TAG + '%'}`;
  const later = (await checkBillingIntegrity()).find((a) => a.key === 'apple_unproven');
  assert(!later || !later.detail.includes(TAG), 'and it leaves the email by itself after three days (nothing else closes it)');
  assert(!!identity && !/[\u2013\u2014]/.test(identity.UPDATE_APP_MESSAGE) && !/[\u2013\u2014]/.test(alerts.map((a) => `${a.title} ${a.detail}`).join(' ')), 'no long dashes in either');
} catch (e) {
  fail++; console.error('CRASH', e);
} finally {
  delete process.env.IAP_LEGACY_IDS;
  for (const uid of users) {
    await sql`DELETE FROM billing_conflicts WHERE workspace_id IN (SELECT id FROM workspaces WHERE owner_id = ${uid})`.catch(() => {});
    await sql`DELETE FROM workspaces WHERE owner_id = ${uid}`.catch(() => {});
    await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
  await sql`DELETE FROM webhook_failures WHERE source = 'revenuecat' AND message LIKE ${'%' + TAG + '%'}`.catch(() => {});
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
