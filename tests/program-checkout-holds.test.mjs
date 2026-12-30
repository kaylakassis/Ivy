// Programs: seat limits and "first N" codes hold at payment, not only at
// the moment a checkout opens.
//
// Both limits were checked when a checkout OPENED, against who had already
// paid, and the checkout then stayed payable for a day. Everyone who had
// the checkout open at the same time got through: on a launch morning a
// ten-seat cohort, or a ten-use code, could be paid for by as many people
// as clicked in the first few minutes.
//
// Now opening a checkout for anything with a limit holds one place for
// that buyer (api/_lib/programHolds.js), a held place counts as taken,
// and the checkout closes after 31 minutes. Real handlers against local
// Postgres; the payment provider is mocked by replacing globalThis.fetch;
// webhooks arrive as real signed payloads.
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/program-checkout-holds.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';

process.env.STRIPE_SECRET_KEY = 'sk_test_holds';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_holds';
process.env.SECRETS_KEY = process.env.SECRETS_KEY || 'a'.repeat(64);
process.env.APP_URL ||= 'https://www.joinivy.ai';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { encrypt } from '../api/_lib/secrets.js';
import platformWebhook from '../api/webhooks/stripe-platform.js';
import legacyWebhook from '../api/webhooks/stripe/[workspaceId].js';
import { stripeHas, stripeHeld } from './_lib/stripeHas.mjs';
import programsIndex from '../api/programs/index.js';
import programById from '../api/programs/[id].js';
import programPublic from '../api/programs/public/[id].js';
import programCheckout from '../api/programs/checkout.js';
import programCoupons from '../api/programs/coupons.js';
import couponCheck from '../api/programs/coupon-check.js';
import programCohorts from '../api/programs/[id]/cohorts.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

// ── payment provider + mail mock ─────────────────────────────────────
const calls = [];
let seq = 0;
let failNextSession = null; // { status, error } for the next checkout session
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url); const method = (init.method || 'GET').toUpperCase();
  { const held = stripeHeld(u, method); if (held) return json(held); }
  if (/api\.resend\.com/.test(u)) return json({ id: 'em' });
  const body = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {};
  calls.push({ url: u, method, body });
  if (/\/v1\/customers\?/.test(u) && method === 'GET') return json({ data: [] });
  if (/\/v1\/customers$/.test(u) && method === 'POST') return json({ id: `cus_${++seq}` });
  if (/\/v1\/coupons$/.test(u) && method === 'POST') return json({ id: `co_${++seq}`, ...body });
  if (/\/v1\/checkout\/sessions$/.test(u) && method === 'POST') {
    if (failNextSession) { const f = failNextSession; failNextSession = null; return json({ error: f.error }, f.status); }
    return json({ id: `cs_${++seq}`, url: `https://checkout.stripe.com/c/${seq}`, expires_at: body.expires_at ? Number(body.expires_at) : null });
  }
  return json({});
};
const sessions = () => calls.filter((c) => /\/v1\/checkout\/sessions$/.test(c.url) && c.method === 'POST');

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
const IPB = `10.${1 + Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`;
let ipN = 10;
function req({ method = 'GET', cookie, query = {}, body, ip } = {}) {
  return { method, url: '/t', query, body,
    headers: { 'content-type': 'application/json', host: HOST, origin: `https://${HOST}`, 'x-forwarded-for': ip || `${IPB}.${ipN++ % 250}`, 'user-agent': 'test', ...(cookie ? { cookie } : {}) } };
}
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
let evtN = 0;
async function fire(type, object, acct) {
  const payload = JSON.stringify({ id: `evt_hold_${Date.now()}_${++evtN}`, type, account: acct, data: { object } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET).update(`${ts}.${payload}`).digest('hex');
  const res = mkRes();
  await platformWebhook({ method: 'POST', url: '/api/webhooks/stripe-platform', body: payload, headers: { 'stripe-signature': `t=${ts},v1=${sig}`, 'content-type': 'application/json' } }, res);
  return res;
}
async function fireLegacy(wid, type, object) {
  // The per-business webhook reads the session back from Stripe before it
  // acts (tests/_lib/stripeHas.mjs): this is what Stripe holds.
  if (type.startsWith('checkout.session.')) stripeHas(object);
  const payload = JSON.stringify({ id: `evt_holdl_${Date.now()}_${++evtN}`, type, data: { object } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', 'whsec_legacy_holds').update(`${ts}.${payload}`).digest('hex');
  const res = mkRes();
  await legacyWebhook({ method: 'POST', url: `/api/webhooks/stripe/${wid}`, query: { workspaceId: wid }, body: payload, headers: { 'stripe-signature': `t=${ts},v1=${sig}`, 'content-type': 'application/json' } }, res);
  return res;
}

const T = `hold${Date.now()}`;
const users = [];
async function mkOwner(label) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`${T}-${label}@example.com`}, 'x', ${`${label} Owner`}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone) VALUES (${wid}, ${`${label} Studio`}, ${`${T}-${label}`}, 'America/New_York')
    ON CONFLICT (workspace_id) DO UPDATE SET biz_name = ${`${label} Studio`}`;
  const acct = `acct_${T}_${label}`;
  await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, currency, stripe_webhook_secret_encrypted)
            VALUES (${wid}, ${acct}, 'complete', 'USD', ${encrypt('whsec_legacy_holds')})`;
  users.push(u);
  return { uid: u, wid, acct, cookie: `ivy_session=${signSession(u)}` };
}
const email = (n) => `${n}-${T}@example.com`;
const clientByEmail = async (wid, e) => (await sql`SELECT * FROM clients WHERE workspace_id = ${wid} AND LOWER(email) = ${e.toLowerCase()}`).rows[0];
const holds = async (limitId) => (await sql`SELECT * FROM program_checkout_holds WHERE limit_id = ${limitId} AND expires_at > NOW() ORDER BY created_at`.catch(() => ({ rows: [] }))).rows;
const members = async (cohortId) => (await sql`SELECT COUNT(*)::int AS n FROM program_enrollments WHERE cohort_id = ${cohortId} AND status IN ('active','past_due')`).rows[0].n;
const d = (n) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
const open = (programId, who, extra = {}) => call(programCheckout, req({ method: 'POST', body: { programId, name: who, email: email(who), ...extra } }));
const paid = (id, md, over = {}) => ({ id, mode: 'payment', status: 'complete', payment_status: 'paid', amount_total: 5000, payment_intent: `pi_${id}`, metadata: { purpose: 'program', ...md }, ...over });
const subObj = (id, md, over = {}) => ({ id, object: 'subscription', status: 'active', cancel_at_period_end: false, metadata: { purpose: 'program', ...md },
  current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400, customer: 'cus_x', items: { data: [{ id: 'si_1', price: { id: 'price_inline' } }] }, ...over });

async function run() {
  await ensureSchemaApplied();
  const A = await mkOwner('alpha');
  const mk = async (body) => {
    const r = await call(programsIndex, req({ method: 'POST', cookie: A.cookie, body }));
    await call(programById, req({ method: 'PATCH', cookie: A.cookie, query: { id: r.body.program.id }, body: { status: 'published' } }));
    return r.body.program;
  };
  const mkCohort = async (programId, body) => (await call(programCohorts, req({ method: 'POST', cookie: A.cookie, query: { id: programId }, body }))).body.cohortId;
  const mkCoupon = async (body) => (await call(programCoupons, req({ method: 'POST', cookie: A.cookie, body }))).body.coupon;
  const baseMd = (program, client, extra = {}) => ({ workspace_id: A.wid, program_id: program.id, client_id: client.id, ...extra });

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[1] the last seat of a cohort');
  const prog = await mk({ title: `Cohort ${T}`, priceCents: 5000, delivery: 'cohort' });
  const spring = await mkCohort(prog.id, { name: 'Spring', startDate: d(10), capacity: 2 });
  // One seat is already sold.
  await open(prog.id, 'first', { cohortId: spring });
  const first = await clientByEmail(A.wid, email('first'));
  await fire('checkout.session.completed', paid(`cs_first_${T}`, baseMd(prog, first, { cohort_id: spring })), A.acct);
  assert((await members(spring)) === 1 && (await holds(spring)).length === 0, 'one seat sold: a member, and nothing left held for them');

  let before = sessions().length;
  let r = await open(prog.id, 'ana', { cohortId: spring });
  let cs = sessions().at(-1);
  const now = Math.floor(Date.now() / 1000);
  assert(r.statusCode === 200 && r.body.cohortId === spring && sessions().length === before + 1, 'Ana opens the checkout for the last seat');
  assert(Math.abs(Number(cs.body.expires_at) - (now + 31 * 60)) <= 5, `her checkout closes in 31 minutes instead of a day (expires_at ${cs.body.expires_at ? Number(cs.body.expires_at) - now : 'not set'}s from now)`);
  const ana = await clientByEmail(A.wid, email('ana'));
  let h = await holds(spring);
  assert(h.length === 1 && h[0].client_id === ana.id && h[0].kind === 'cohort' && h[0].workspace_id === A.wid && h[0].program_id === prog.id, 'and the seat is held for her');
  const mins = h[0] ? (new Date(h[0].expires_at).getTime() - Date.now()) / 60000 : 0;
  assert(mins > 39 && mins <= 40.1, `for 40 minutes: the checkout plus time for the payment to be reported (${mins.toFixed(1)})`);

  before = sessions().length;
  r = await open(prog.id, 'ben', { cohortId: spring });
  assert(r.statusCode === 400 && sessions().length === before, `Ben, a minute later, is not given a checkout for the same seat (${r.statusCode})`);
  assert(/held for people who are checking out/.test(r.body?.error || '') && !/[—–]/.test(r.body?.error || ''), `and is told why: "${r.body?.error}"`);
  assert((await holds(spring)).length === 1, 'Ben holds nothing');
  const ben = await clientByEmail(A.wid, email('ben'));
  assert(!!ben && ben.stage === 'lead', 'Ben is still kept as a lead for the owner');

  // Ana goes back and opens it again (a second tab): still one person.
  r = await open(prog.id, 'ana', { cohortId: spring });
  assert(r.statusCode === 200, 'Ana can open her own checkout again');
  r = await open(prog.id, 'ben', { cohortId: spring });
  assert(r.statusCode === 400, 'which does not make room for Ben, and does not count her twice');
  r = await call(programPublic, req({ query: { id: prog.id } }));
  assert(r.body.cohorts?.[0]?.id === spring && r.body.cohorts[0].spotsLeft === 1, 'the sales page still counts paid seats only, so Ana returning to it sees her start date');

  // Ana pays.
  r = await fire('checkout.session.completed', paid(`cs_ana_${T}`, baseMd(prog, ana, { cohort_id: spring })), A.acct);
  assert(r.statusCode === 200 && (await members(spring)) === 2, 'Ana pays and is a member');
  assert((await holds(spring)).length === 0, 'her hold is dropped (both of her open checkouts)');
  r = await open(prog.id, 'ben', { cohortId: spring });
  assert(r.statusCode === 400 && /Enrollment is closed/.test(r.body?.error || ''), `the cohort is now really full, and Ben gets the wording a sold-out program always had (${r.body?.error})`);
  r = await fire('checkout.session.completed', paid(`cs_ana_${T}`, baseMd(prog, ana, { cohort_id: spring })), A.acct);
  assert(r.statusCode === 200 && (await members(spring)) === 2, 'the same payment reported twice changes nothing');

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[2] a buyer who walks away');
  const summer = await mkCohort(prog.id, { name: 'Summer', startDate: d(40), capacity: 1 });
  r = await open(prog.id, 'cara', { cohortId: summer });
  assert(r.statusCode === 200 && (await holds(summer)).length === 1, 'Cara opens the checkout for the only seat');
  r = await open(prog.id, 'dev', { cohortId: summer });
  assert(r.statusCode === 400, 'Dev has to wait');
  await sql`UPDATE program_checkout_holds SET expires_at = NOW() - INTERVAL '1 second' WHERE limit_id = ${summer}`;
  r = await open(prog.id, 'dev', { cohortId: summer });
  const dev = await clientByEmail(A.wid, email('dev'));
  h = await holds(summer);
  assert(r.statusCode === 200 && h.length === 1 && h[0].client_id === dev.id, 'once her 40 minutes are up the seat goes to Dev');
  assert((await sql`SELECT COUNT(*)::int AS n FROM program_checkout_holds WHERE limit_id = ${summer}`).rows[0].n === 1, 'and her stale hold is cleared away');

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[3] many people at the same moment');
  const rush = await mkCohort(prog.id, { name: 'Rush', startDate: d(70), capacity: 3 });
  const crowd = Array.from({ length: 9 }, (_, i) => `rush${i}`);
  before = sessions().length;
  const res1 = await Promise.all(crowd.map((w) => open(prog.id, w, { cohortId: rush })));
  let won = res1.filter((x) => x.statusCode === 200).length;
  assert(won <= 3 && sessions().length - before === won, `nine people click together for three seats: ${won} checkouts opened, never more than three`);
  assert((await holds(rush)).length === won, 'one hold per checkout that opened, none left by the people who were turned away');
  // Anyone turned away while seats were still free can simply try again.
  for (const w of crowd) {
    if ((await holds(rush)).length >= 3) break;
    await open(prog.id, w, { cohortId: rush });
  }
  h = await holds(rush);
  assert(new Set(h.map((x) => x.client_id)).size === 3, 'and all three seats end up held, each for a different person');
  r = await open(prog.id, 'late', { cohortId: rush });
  assert(r.statusCode === 400, 'a tenth person is turned away');
  const refused = res1.find((x) => x.statusCode !== 200);
  assert(!refused || (refused.statusCode === 400 && !/[—–]/.test(refused.body?.error || '')), 'the people turned away get a plain answer, not an error page');

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[4] no start date picked: the next one with room');
  const multi = await mk({ title: `Multi ${T}`, priceCents: 5000, delivery: 'cohort' });
  const m1 = await mkCohort(multi.id, { name: 'One', startDate: d(5), capacity: 1 });
  const m2 = await mkCohort(multi.id, { name: 'Two', startDate: d(25), capacity: 1 });
  r = await open(multi.id, 'eve');
  assert(r.statusCode === 200 && r.body.cohortId === m1, 'Eve gets the soonest');
  r = await open(multi.id, 'fay');
  cs = sessions().at(-1);
  assert(r.statusCode === 200 && r.body.cohortId === m2 && cs.body['metadata[cohort_id]'] === m2, 'Fay, while Eve is paying, is offered the next start date instead of being turned away');
  assert((await holds(m1)).length === 1 && (await holds(m2)).length === 1, 'one seat held in each');
  r = await open(multi.id, 'gus');
  assert(r.statusCode === 400 && /held for people/.test(r.body?.error || ''), 'Gus: every seat is held');
  r = await open(multi.id, 'gus', { cohortId: m1 });
  assert(r.statusCode === 400 && (await holds(m1)).length === 1 && (await holds(m2)).length === 1, 'picking one that is held is refused, and nothing is left held for Gus');

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[5] a code with a use limit ("first 2")');
  const course = await mk({ title: `Course ${T}`, priceCents: 5000, billing: 'one_time' });
  const code = `FIRST2${String(Date.now()).slice(-6)}`;
  const coupon = await mkCoupon({ code, kind: 'percent', percentOff: 50, duration: 'once', maxRedemptions: 2, programId: course.id });
  r = await open(course.id, 'hal', { couponCode: code });
  cs = sessions().at(-1);
  assert(r.statusCode === 200 && r.body.couponApplied === true && cs.body['discounts[0][coupon]'] && Number(cs.body.expires_at) > now, 'Hal opens a checkout with the code: applied, and the checkout is a 31-minute one');
  r = await open(course.id, 'ida', { couponCode: code });
  assert(r.statusCode === 200 && (await holds(coupon.id)).length === 2, 'Ida too: both uses are now held');
  before = sessions().length;
  r = await open(course.id, 'jon', { couponCode: code });
  assert(r.statusCode === 400 && r.body.error === "This code isn't valid for this program." && sessions().length === before, `Jon, third, cannot open a discounted checkout (${r.statusCode}); same answer as any other unusable code`);
  r = await open(course.id, 'jon');
  cs = sessions().at(-1);
  assert(r.statusCode === 200 && !cs.body['discounts[0][coupon]'] && !('expires_at' in cs.body), 'without the code Jon buys at full price, on an ordinary checkout');
  r = await call(couponCheck, req({ method: 'POST', body: { programId: course.id, code } }));
  assert(r.statusCode === 200 && r.body.valid === true, 'the "Apply a code" preview still answers from paid uses only (the checkout is what decides)');
  const hal = await clientByEmail(A.wid, email('hal')); const ida = await clientByEmail(A.wid, email('ida'));
  await fire('checkout.session.completed', paid(`cs_hal_${T}`, baseMd(course, hal, { coupon_id: coupon.id }), { amount_total: 2500, total_details: { amount_discount: 2500 } }), A.acct);
  const used = async () => (await sql`SELECT COUNT(*)::int AS n FROM program_coupon_redemptions WHERE coupon_id = ${coupon.id}`).rows[0].n;
  h = await holds(coupon.id);
  assert((await used()) === 1 && h.length === 1 && h[0].client_id === ida.id, 'Hal pays: one use recorded, his hold dropped, Ida still holding the other');
  r = await open(course.id, 'jon', { couponCode: code });
  assert(r.statusCode === 400, 'still no use free for Jon');
  await sql`UPDATE program_checkout_holds SET expires_at = NOW() - INTERVAL '1 second' WHERE limit_id = ${coupon.id}`;
  r = await open(course.id, 'jon', { couponCode: code });
  assert(r.statusCode === 200 && r.body.couponApplied === true, 'Ida never pays: when her checkout has closed, Jon gets the second use');
  const jon = await clientByEmail(A.wid, email('jon'));
  await fire('checkout.session.completed', paid(`cs_jon_${T}`, baseMd(course, jon, { coupon_id: coupon.id }), { amount_total: 2500, total_details: { amount_discount: 2500 } }), A.acct);
  r = await open(course.id, 'kim', { couponCode: code });
  assert((await used()) === 2 && r.statusCode === 400 && (await holds(coupon.id)).length === 0, 'two paid uses: the code is used up for good, and never used a third time');

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[6] a checkout that does not open leaves nothing held');
  const solo = await mkCohort(prog.id, { name: 'Solo', startDate: d(100), capacity: 1 });
  const code1 = `ONE${String(Date.now()).slice(-6)}`;
  const one = await mkCoupon({ code: code1, kind: 'percent', percentOff: 10, duration: 'once', maxRedemptions: 1, programId: prog.id });
  // The code's only use is held by someone else: the seat taken a moment
  // earlier in the same request is given back.
  // Lee asks for a start date whose seats are all held: refused before the
  // code is even looked at, so the code's only use is not taken for Lee.
  r = await open(prog.id, 'lee', { cohortId: rush, couponCode: code1 });
  assert(r.statusCode === 400 && (await holds(one.id)).length === 0, 'refused for the seat: the code is not held for a checkout that never opened');
  const lou = await open(prog.id, 'lou', { cohortId: solo, couponCode: code1 });
  r = await open(prog.id, 'max', { cohortId: solo, couponCode: code1 });
  assert(lou.statusCode === 200 && r.statusCode === 400 && (await holds(solo)).length === 1 && (await holds(one.id)).length === 1, 'Lou holds the only seat and the only use of a code; Max is refused');
  await sql`DELETE FROM program_checkout_holds WHERE limit_id = ${solo}`;
  r = await open(prog.id, 'max', { cohortId: solo, couponCode: code1 });
  assert(r.statusCode === 400 && r.body.error === "This code isn't valid for this program." && (await holds(solo)).length === 0, 'the seat is free but the code is not: refused for the code, and the seat is NOT left held for Max');
  await sql`DELETE FROM program_checkout_holds WHERE limit_id = ${one.id}`;
  // The payment provider is down.
  failNextSession = { status: 500, error: { message: 'boom', type: 'api_error' } };
  const origErr = console.error; console.error = () => {};
  r = await open(prog.id, 'max', { cohortId: solo, couponCode: code1 });
  console.error = origErr;
  assert(r.statusCode >= 500 && (await holds(solo)).length === 0 && (await holds(one.id)).length === 0, 'the payment provider fails: no checkout, so the seat and the code go straight back');
  // The payment provider's own count says the code is used up.
  failNextSession = { status: 400, error: { code: 'coupon_expired', message: 'Coupon X is expired and cannot be applied.', type: 'invalid_request_error' } };
  r = await open(prog.id, 'max', { cohortId: solo, couponCode: code1 });
  assert(r.statusCode === 400 && r.body.error === "This code isn't valid for this program." && (await holds(solo)).length === 0, `the payment provider refuses the code as used up: the buyer gets the usual answer, not an error (${r.statusCode} ${r.body?.error})`);
  r = await open(prog.id, 'max', { cohortId: solo, couponCode: code1 });
  assert(r.statusCode === 200 && (await holds(solo)).length === 1 && (await holds(one.id)).length === 1, 'and the next try goes through');

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[7] paid by bank debit (the money takes days)');
  const max = await clientByEmail(A.wid, email('max'));
  const mdMax = baseMd(prog, max, { cohort_id: solo, coupon_id: one.id });
  r = await fire('checkout.session.completed', paid(`cs_max_${T}`, mdMax, { payment_status: 'unpaid' }), A.acct);
  h = [...(await holds(solo)), ...(await holds(one.id))];
  const days = (x) => (new Date(x.expires_at).getTime() - Date.now()) / 86400_000;
  assert(r.statusCode === 200 && (await members(solo)) === 0 && h.length === 2 && h.every((x) => days(x) > 9.9 && days(x) < 10.1), 'checkout finished, debit pending: not a member yet, and the seat and the code stay held for 10 days');
  r = await open(prog.id, 'ned', { cohortId: solo });
  assert(r.statusCode === 400, 'nobody else is sold the seat in the meantime');
  r = await fire('checkout.session.async_payment_failed', paid(`cs_max_${T}`, mdMax, { payment_status: 'unpaid' }), A.acct);
  assert(r.statusCode === 200 && (await holds(solo)).length === 0 && (await holds(one.id)).length === 0, 'the debit bounces: the seat and the code go back on sale');
  r = await open(prog.id, 'ned', { cohortId: solo });
  assert(r.statusCode === 200, 'and Ned can buy the seat');
  const ned = await clientByEmail(A.wid, email('ned'));
  const mdNed = baseMd(prog, ned, { cohort_id: solo });
  await fire('checkout.session.completed', paid(`cs_ned_${T}`, mdNed, { payment_status: 'unpaid' }), A.acct);
  r = await fireLegacy(A.wid, 'checkout.session.async_payment_failed', paid(`cs_ned_${T}`, mdNed, { payment_status: 'unpaid' }));
  assert(r.statusCode === 200 && (await holds(solo)).length === 0, `the older per-business webhook gives a bounced seat back too (${r.statusCode} ${JSON.stringify(r.body).slice(0, 80)})`);
  await open(prog.id, 'ned', { cohortId: solo });
  await fire('checkout.session.completed', paid(`cs_ned2_${T}`, mdNed, { payment_status: 'unpaid' }), A.acct);
  r = await fire('checkout.session.async_payment_succeeded', paid(`cs_ned2_${T}`, mdNed), A.acct);
  assert(r.statusCode === 200 && (await members(solo)) === 1 && (await holds(solo)).length === 0, 'a debit that settles: Ned is a member and the hold is dropped');

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[8] a monthly program with cohorts');
  const club = await mk({ title: `Club ${T}`, priceCents: 2900, billing: 'month', delivery: 'cohort' });
  const circle = await mkCohort(club.id, { name: 'Circle', startDate: d(15), capacity: 1 });
  r = await open(club.id, 'oli', { cohortId: circle });
  cs = sessions().at(-1);
  assert(r.statusCode === 200 && cs.body.mode === 'subscription' && Number(cs.body.expires_at) > now && (await holds(circle)).length === 1, 'Oli opens a subscription checkout: seat held, 31-minute checkout');
  const oli = await clientByEmail(A.wid, email('oli'));
  const mdOli = baseMd(club, oli, { cohort_id: circle });
  r = await fire('customer.subscription.created', subObj(`sub_oli_${T}`, mdOli, { status: 'incomplete' }), A.acct);
  h = await holds(circle);
  const hrs = h[0] ? (new Date(h[0].expires_at).getTime() - Date.now()) / 3600_000 : 0;
  assert(r.statusCode === 200 && (await members(circle)) === 0 && h.length === 1 && hrs > 23.9 && hrs < 24.1, 'first payment still being confirmed: not a member yet, seat kept for 24 hours');
  r = await open(club.id, 'pia', { cohortId: circle });
  assert(r.statusCode === 400, 'nobody else is sold it meanwhile');
  r = await fire('customer.subscription.updated', subObj(`sub_oli_${T}`, mdOli), A.acct);
  assert(r.statusCode === 200 && (await members(circle)) === 1 && (await holds(circle)).length === 0, 'the subscription goes active: Oli is a member, the hold is dropped');
  r = await open(club.id, 'pia', { cohortId: circle });
  assert(r.statusCode === 400 && /Enrollment is closed|no longer open/.test(r.body?.error || ''), 'and the cohort is full');
  const circle2 = await mkCohort(club.id, { name: 'Circle 2', startDate: d(45), capacity: 1 });
  await open(club.id, 'pia', { cohortId: circle2 });
  const pia = await clientByEmail(A.wid, email('pia'));
  r = await fire('customer.subscription.created', subObj(`sub_pia_${T}`, baseMd(club, pia, { cohort_id: circle2 }), { status: 'incomplete_expired' }), A.acct);
  assert((await members(circle2)) === 0 && (await holds(circle2)).length === 0, 'a first payment that never goes through: the seat goes back on sale');

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[9] nothing changes where there is no limit');
  const openEnded = await mkCohort(prog.id, { name: 'Open', startDate: d(130) });
  const anyCode = `ANY${String(Date.now()).slice(-6)}`;
  const any = await mkCoupon({ code: anyCode, kind: 'percent', percentOff: 10, duration: 'once', programId: prog.id });
  const rowsBefore = (await sql`SELECT COUNT(*)::int AS n FROM program_checkout_holds`).rows[0].n;
  r = await open(prog.id, 'quin', { cohortId: openEnded, couponCode: anyCode });
  cs = sessions().at(-1);
  assert(r.statusCode === 200 && !('expires_at' in cs.body) && cs.body['metadata[cohort_id]'] === openEnded && cs.body['metadata[coupon_id]'] === any.id, 'a cohort with no seat limit and a code with no use limit: the ordinary checkout, open for the usual day');
  r = await open(course.id, 'quin');
  assert(r.statusCode === 200 && !('expires_at' in sessions().at(-1).body), 'a program with no cohorts and no code: unchanged');
  assert((await sql`SELECT COUNT(*)::int AS n FROM program_checkout_holds`).rows[0].n === rowsBefore, 'and nothing is held');

  // ════════════════════════════════════════════════════════════════════
  console.log('\n[10] housekeeping');
  // Another business's holds are never touched by a payment in this one.
  const B = await mkOwner('beta');
  const bClient = (await sql`INSERT INTO clients (workspace_id, name, email, stage) VALUES (${B.wid}, 'Bee', ${email('bee')}, 'lead') RETURNING id`).rows[0].id;
  const bProg = (await sql`INSERT INTO programs (workspace_id, title, price_cents, status) VALUES (${B.wid}, 'B program', 1000, 'published') RETURNING id`).rows[0].id;
  await sql`INSERT INTO program_checkout_holds (workspace_id, program_id, client_id, kind, limit_id, expires_at) VALUES (${B.wid}, ${bProg}, ${bClient}, 'cohort', ${solo}, NOW() + INTERVAL '30 minutes')`;
  await fire('checkout.session.async_payment_failed', paid(`cs_x_${T}`, { workspace_id: A.wid, program_id: prog.id, client_id: bClient, cohort_id: solo }, { payment_status: 'unpaid' }), A.acct);
  assert((await sql`SELECT COUNT(*)::int AS n FROM program_checkout_holds WHERE workspace_id = ${B.wid}`).rows[0].n === 1, "an event for one business cannot release a hold that belongs to another");
  await sql`DELETE FROM clients WHERE id = ${bClient}`;
  assert((await sql`SELECT COUNT(*)::int AS n FROM program_checkout_holds WHERE workspace_id = ${B.wid}`).rows[0].n === 0, 'a deleted client takes their holds with them');
  const src = fs.readFileSync(new URL('../api/programs/checkout.js', import.meta.url), 'utf8');
  assert(src.indexOf('holdPlace(') > 0 && src.indexOf('holdPlace(') < src.indexOf('findOrCreateCustomer({') && src.indexOf('holdPlace(') < src.indexOf("stripeFetch('/checkout/sessions'"), 'a place is held before anything is created on the payment account');

  // ── cleanup ──
  for (const u of users) await sql`DELETE FROM workspaces WHERE owner_id = ${u}`.catch(() => {});
  for (const u of users) await sql`DELETE FROM users WHERE id = ${u}`.catch(() => {});
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error('Fatal:', e); process.exit(1); });
