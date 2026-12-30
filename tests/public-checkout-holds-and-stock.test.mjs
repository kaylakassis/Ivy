// Limited things stay buyable, and are not sold twice.
//
// Programs: opening a checkout holds a seat (or one use of a "first N"
// code) for 40 minutes and costs nothing, so one visitor typing a new
// email each time could hold every seat and nobody could buy.
//
// Shop: stock was compared with each cart line on its own (ten lines of
// one unit bought ten of a product with one left), and when two people
// paid for the last unit the count was just clamped at zero.
//
//   [1] one address holds places for two buyers in a program, not more;
//       everyone else can still buy
//   [2] the same for a code with a limited number of uses
//   [3] a hold that has run out frees the address again
//   [4] shop: the same product on several cart lines is added up
//   [5] shop: stock is taken when the payment arrives, only if it is
//       there; the buyer who paid second is not silently given nothing
//   [6] shop: two payments for the last unit at the same moment
//
// Run: node --import ./tests/bootstrap.mjs ./tests/public-checkout-holds-and-stock.test.mjs
import crypto from 'node:crypto';

process.env.STRIPE_SECRET_KEY = 'sk_test_holds_stock';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_holds_stock';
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
import programCohorts from '../api/programs/[id]/cohorts.js';
import shopCheckout from '../api/site/[handle]/checkout.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));
const background = [];
globalThis[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: (p) => { background.push(p); } }) };
async function drain() { while (background.length) await background.shift(); await settle(100); }

// ── payment provider + mail, answered here ───────────────────────────
const calls = []; const emails = [];
let seq = 0;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url); const method = (init.method || 'GET').toUpperCase();
  if (/api\.resend\.com/.test(u)) { try { emails.push(JSON.parse(String(init.body))); } catch { /* ignore */ } return json({ id: `em_${++seq}` }); }
  const body = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {};
  calls.push({ url: u, method, body });
  if (/\/v1\/customers\?/.test(u) && method === 'GET') return json({ data: [] });
  if (/\/v1\/customers$/.test(u) && method === 'POST') return json({ id: `cus_hs_${++seq}` });
  if (/\/v1\/coupons$/.test(u) && method === 'POST') return json({ id: `co_hs_${++seq}`, ...body });
  if (/\/v1\/checkout\/sessions$/.test(u) && method === 'POST') return json({ id: `cs_hs_${++seq}`, url: `https://checkout.stripe.com/c/${seq}`, expires_at: body.expires_at ? Number(body.expires_at) : null });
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
const T = `hs${Date.now()}${Math.floor(Math.random() * 1000)}`;
const A = 11 + Math.floor(Math.random() * 200), B = 1 + Math.floor(Math.random() * 250);
let ipN = 0;
const freshIp = () => { ipN += 1; return `${A}.${B}.${Math.floor(ipN / 250)}.${(ipN % 250) + 1}`; };
function req({ method = 'GET', cookie, query = {}, body, ip } = {}) {
  return { method, url: '/t', query, body,
    headers: { 'content-type': 'application/json', host: HOST, origin: `https://${HOST}`, 'x-forwarded-for': ip || freshIp(), 'user-agent': 'test', ...(cookie ? { cookie } : {}) } };
}
async function call(handler, r) { const res = mkRes(); await handler(r, res); return res; }
let evtN = 0;
async function fire(type, object, acct) {
  const payload = JSON.stringify({ id: `evt_${T}_${++evtN}`, type, account: acct, data: { object } });
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET).update(`${ts}.${payload}`).digest('hex');
  return call(platformWebhook, { method: 'POST', url: '/api/webhooks/stripe-platform', body: payload, headers: { 'stripe-signature': `t=${ts},v1=${sig}`, 'content-type': 'application/json' } });
}

const email = (n) => `${n}-${T}@example.com`;
const d = (n) => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);
// One entry per buyer holding a place (a buyer with two tabs open is one).
const liveHolds = async (limitId) => (await sql`SELECT DISTINCT client_id FROM program_checkout_holds WHERE limit_id = ${limitId} AND expires_at > NOW()`).rows;

async function main() {
  await ensureSchemaApplied();
  const ownerEmail = `${T}-owner@example.com`;
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${ownerEmail}, 'x', 'Olive Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${uid}, 'Hold Studio', 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone) VALUES (${wid}, 'Hold Studio', ${T}, 'America/New_York')
    ON CONFLICT (workspace_id) DO UPDATE SET biz_name = 'Hold Studio'`;
  const acct = `acct_${T}`;
  await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, currency) VALUES (${wid}, ${acct}, 'complete', 'USD')`;
  const cookie = `ivy_session=${signSession(uid)}`;
  const mk = async (body) => {
    const r = await call(programsIndex, req({ method: 'POST', cookie, body }));
    await call(programById, req({ method: 'PATCH', cookie, query: { id: r.body.program.id }, body: { status: 'published' } }));
    return r.body.program;
  };
  const open = (programId, who, ip, extra = {}) => call(programCheckout, req({ method: 'POST', ip, body: { programId, name: who, email: email(who), ...extra } }));
  let r;

  console.log('\n[1] one address cannot hold every seat');
  const prog = await mk({ title: `Cohort ${T}`, priceCents: 5000, delivery: 'cohort' });
  const spring = (await call(programCohorts, req({ method: 'POST', cookie, query: { id: prog.id }, body: { name: 'Spring', startDate: d(10), capacity: 4 } }))).body.cohortId;
  const one = freshIp();
  r = await open(prog.id, 'pat', one, { cohortId: spring });
  const r2 = await open(prog.id, 'sam', one, { cohortId: spring });
  assert(r.statusCode === 200 && r2.statusCode === 200 && (await liveHolds(spring)).length === 2, `two people signing up from one connection both get a checkout (${r.statusCode}, ${r2.statusCode})`);
  let before = sessions().length;
  r = await open(prog.id, 'fake3', one, { cohortId: spring });
  assert(r.statusCode === 400 && sessions().length === before, `a third buyer's checkout from that connection is not opened (${r.statusCode})`);
  assert(/already have checkouts open/.test(r.body?.error || '') && !/[–—]/.test(r.body?.error || ''), `and they are told why, plainly: "${r.body?.error}"`);
  r = await open(prog.id, 'fake4', one, { cohortId: spring });
  assert(r.statusCode === 400 && (await liveHolds(spring)).length === 2, 'nor a fourth: the connection holds two seats, not the cohort');
  r = await open(prog.id, 'fake5', one);
  assert(r.statusCode === 400 && /already have checkouts open/.test(r.body?.error || ''), 'leaving the start date out does not get around it');
  r = await open(prog.id, 'pat', one, { cohortId: spring });
  assert(r.statusCode === 200 && (await liveHolds(spring)).length === 2, 'someone who already holds a seat can open their own checkout again');
  r = await open(prog.id, 'gina', undefined, { cohortId: spring });
  const r3 = await open(prog.id, 'hugo', undefined, { cohortId: spring });
  assert(r.statusCode === 200 && r3.statusCode === 200, `real buyers elsewhere still get the two seats that are left (${r.statusCode}, ${r3.statusCode})`);
  // A script walking through the addresses of one IPv6 connection.
  const prog6 = await mk({ title: `Six ${T}`, priceCents: 5000, delivery: 'cohort' });
  const six = (await call(programCohorts, req({ method: 'POST', cookie, query: { id: prog6.id }, body: { name: 'Six', startDate: d(12), capacity: 5 } }))).body.cohortId;
  const v6 = `2001:db8:${(A * 250 + B).toString(16)}:${Math.floor(Math.random() * 65000).toString(16)}`;
  const codes = [];
  for (let i = 1; i <= 4; i++) codes.push((await open(prog6.id, `v6-${i}`, `${v6}::${i.toString(16)}`, { cohortId: six })).statusCode);
  assert(codes.join() === '200,200,400,400' && (await liveHolds(six)).length === 2, `changing address inside one IPv6 /64 does not help (${codes.join(', ')})`);

  console.log('\n[2] a code with a limited number of uses');
  const course = await mk({ title: `Course ${T}`, priceCents: 9000, delivery: 'evergreen' });
  const code = `FIRST${T.slice(-6)}`.toUpperCase();
  const coupon = (await call(programCoupons, req({ method: 'POST', cookie, body: { code, kind: 'percent', percentOff: 50, duration: 'once', maxRedemptions: 4, programId: course.id } }))).body.coupon;
  const two = freshIp();
  const c1 = await open(course.id, 'c1', two, { couponCode: code });
  const c2 = await open(course.id, 'c2', two, { couponCode: code });
  const c3 = await open(course.id, 'c3', two, { couponCode: code });
  assert(c1.statusCode === 200 && c2.statusCode === 200 && c3.statusCode === 400 && (await liveHolds(coupon.id)).length === 2, `one connection holds two uses of the code, not all four (${c1.statusCode}, ${c2.statusCode}, ${c3.statusCode})`);
  r = await open(course.id, 'c3', two);
  assert(r.statusCode === 200, `the third buyer can still buy without the code: that checkout holds nothing (${r.statusCode})`);
  r = await open(course.id, 'c9', undefined, { couponCode: code });
  assert(r.statusCode === 200, 'a buyer elsewhere can still use the code');

  console.log('\n[3] a hold that has run out');
  await sql`UPDATE program_checkout_holds SET expires_at = NOW() - INTERVAL '1 second' WHERE limit_id = ${spring}`;
  r = await open(prog.id, 'fake3', one, { cohortId: spring });
  assert(r.statusCode === 200, `once its holds have run out the connection can sign someone up again (${r.statusCode})`);

  // ════════════════════════════════════════════════════════════════════
  const handle = `shop-${T}`;
  await sql`INSERT INTO websites (workspace_id, handle, published_at) VALUES (${wid}, ${handle}, NOW())`;
  const product = async (name, stock, track = true) => (await sql`INSERT INTO products (workspace_id, name, price, track_stock, stock_qty, active)
    VALUES (${wid}, ${name}, 24, ${track}, ${stock}, TRUE) RETURNING id`).rows[0].id;
  const stockOf = async (id) => Number((await sql`SELECT stock_qty FROM products WHERE id = ${id}`).rows[0].stock_qty);
  const cart = (items, who) => call(shopCheckout, req({ method: 'POST', query: { handle }, body: { items, customer: { name: `Shopper ${who}`, email: email(`shop-${who}`) } } }));
  const orderOf = async (who) => (await sql`SELECT * FROM orders WHERE workspace_id = ${wid} AND customer_email = ${email(`shop-${who}`)} ORDER BY created_at DESC LIMIT 1`).rows[0];
  const pay = (order) => fire('payment_intent.succeeded', { id: `pi_${order.id.slice(0, 8)}_${T}`, amount_received: Math.round(Number(order.total) * 100), metadata: { order_id: order.id, workspace_id: wid } }, acct);
  const shortNotes = async () => (await sql`SELECT title, body FROM notifications WHERE workspace_id = ${wid} AND tag LIKE 'order-short-%'`).rows;
  const shortMails = () => emails.filter((m) => [].concat(m.to).includes(ownerEmail) && /could not be filled from stock/.test(m.subject || ''));

  console.log('\n[4] shop: the same product on several cart lines');
  const lastOne = await product('Last Candle', 1);
  before = sessions().length;
  r = await cart([{ productId: lastOne, qty: 1 }, { productId: lastOne, qty: 1 }, { productId: lastOne, qty: 1 }], 'greedy');
  assert(r.statusCode === 400 && sessions().length === before && !(await orderOf('greedy')), `three lines of one unit, one in stock: refused (${r.statusCode})`);
  assert(/only has 1 left/.test(r.body?.error || ''), `with the usual message (${r.body?.error})`);
  const plenty = await product('Plain Candle', 10);
  r = await cart([{ productId: plenty, qty: 2 }, { productId: plenty, qty: 3 }], 'split');
  let o = await orderOf('split');
  assert(r.statusCode === 200 && o?.items?.length === 1 && o.items[0].qty === 5 && Number(o.total) === 120, `two lines of a product that IS in stock become one line of five ($${o?.total})`);
  const cs = sessions().at(-1);
  assert(cs?.body['line_items[0][quantity]'] === '5' && !cs.body['line_items[1][quantity]'], 'and the payment page is asked for five of it, once');
  const gone = await product('Gone Candle', 0);
  r = await cart([{ productId: gone, qty: 1 }], 'late');
  assert(r.statusCode === 400 && /sold out/.test(r.body?.error || ''), `nothing left reads "sold out" (${r.body?.error})`);

  console.log('\n[5] shop: stock is taken when the payment arrives, if it is there');
  const three = await product('Trio Candle', 3);
  await cart([{ productId: three, qty: 2 }], 'first');
  await cart([{ productId: three, qty: 2 }], 'second');   // both carts were fine when they were opened
  const o1 = await orderOf('first'); const o2 = await orderOf('second');
  r = await pay(o1);
  await drain();
  assert(r.statusCode === 200 && (await stockOf(three)) === 1 && (await shortNotes()).length === 0, 'the first payment takes its two: one left, nobody alerted');
  r = await pay(o2);
  await drain();
  assert(r.statusCode === 200 && (await orderOf('second')).status === 'paid', 'the second payment is still recorded as paid (the money did arrive)');
  assert((await stockOf(three)) === 1, `but takes nothing it cannot have in full: the count is still the true one (${await stockOf(three)})`);
  const notes = await shortNotes();
  assert(notes.length === 1 && /not enough stock/.test(notes[0].title) && /2 x Trio Candle/.test(notes[0].body), `the owner is told which order came up short (${notes[0]?.body})`);
  const mails = shortMails();
  assert(mails.length === 1 && /Trio Candle/.test(mails[0].html) && /refund/i.test(mails[0].html), 'by email too, with what to do about it');
  assert(mails.length === 1 && !/[–—]/.test(mails[0].subject + mails[0].html.replace(/<[^>]+>/g, ' ')), 'in plain words, no long dashes');
  r = await pay(o2);
  await drain();
  assert((await stockOf(three)) === 1 && (await shortNotes()).length === 1 && shortMails().length === 1, 'the same payment reported again changes nothing and alerts nobody twice');
  // A product whose stock is not counted is never "short".
  const free = await product('Made To Order', 0, false);
  await cart([{ productId: free, qty: 4 }], 'custom');
  r = await pay(await orderOf('custom'));
  await drain();
  assert(r.statusCode === 200 && (await orderOf('custom')).status === 'paid' && (await shortNotes()).length === 1, 'a product without stock counting: paid, no alert');

  console.log('\n[6] shop: two payments for the last unit at the same moment');
  const single = await product('Only One', 1);
  await cart([{ productId: single, qty: 1 }], 'x');
  await cart([{ productId: single, qty: 1 }], 'y');
  const ox = await orderOf('x'); const oy = await orderOf('y');
  const mailsBefore = shortMails().length;
  const [px, py] = await Promise.all([pay(ox), pay(oy)]);
  await drain();
  assert(px.statusCode === 200 && py.statusCode === 200 && (await orderOf('x')).status === 'paid' && (await orderOf('y')).status === 'paid', 'both payments are recorded');
  assert((await stockOf(single)) === 0, 'the one unit is taken once');
  assert(shortMails().length === mailsBefore + 1 && /Only One/.test(shortMails().at(-1)?.html || ''), `and exactly one of the two orders is flagged to the owner (${shortMails().length - mailsBefore})`);

  await sql`DELETE FROM webhook_event_dedup WHERE event_id LIKE ${`evt_${T}%`}`.catch(() => {});
  await sql`DELETE FROM orders WHERE workspace_id = ${wid}`;
  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id = ${uid}`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); console.log(`\nFAIL: ${pass} passed, ${fail + 1} failed`); process.exit(1); });
