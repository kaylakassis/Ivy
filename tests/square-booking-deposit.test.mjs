// A booking deposit paid through Square is recorded.
//
// A deposit has no invoice. When the booking page creates the Square
// payment link it stores Square's order id on the booking. The Square
// webhook only looked for an INVOICE with that order id, found none, and
// ignored the payment: the client had paid, and the booking kept showing
// the deposit as unpaid.
//
//   [1] the deposit payment marks the booking's deposit as paid, once,
//       however many times Square repeats the event
//   [2] a payment that is not complete, or is less than the deposit, does
//       not mark it paid
//   [3] an invoice paid through Square still works as before
//   [4] another business's booking with the same order id is not touched
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/square-booking-deposit.test.mjs
import crypto from 'node:crypto';
process.env.SQUARE_WEBHOOK_SIGNATURE_KEY = 'sq_test_signature_key';
process.env.APP_URL = 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import squareWebhook from '../api/webhooks/square/[workspaceId].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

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
let evN = 0;
async function squareSays(wid, { type = 'payment.updated', orderId, paymentId, cents, status = 'COMPLETED', eventId = null }) {
  const raw = JSON.stringify({ event_id: eventId || `sq_evt_${S}_${++evN}`, type,
    data: { object: { payment: { id: paymentId, order_id: orderId, status, amount_money: { amount: cents, currency: 'USD' } } } } });
  const url = `https://www.joinivy.ai/api/webhooks/square/${wid}`;
  const sig = crypto.createHmac('sha256', process.env.SQUARE_WEBHOOK_SIGNATURE_KEY).update(url + raw).digest('base64');
  const res = mkRes();
  await squareWebhook({ method: 'POST', url: `/api/webhooks/square/${wid}`, query: { workspaceId: wid }, body: raw,
    headers: { 'x-square-hmacsha256-signature': sig, 'content-type': 'application/json' } }, res);
  return res;
}

const users = [];
async function mkBiz(label) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`sbd-${label}-${S}@example.com`}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(u);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  await sql`INSERT INTO finance_settings (workspace_id, square_merchant_id, square_location_id, payment_provider)
    VALUES (${wid}, ${`MERCHANT_${label}_${S}`}, 'LOC1', 'square')`;
  const svc = (await sql`INSERT INTO services (workspace_id, name, price, duration_minutes, visibility) VALUES (${wid}, 'Session', 100, 60, 'public') RETURNING id`).rows[0].id;
  let n = 0;
  const booking = async (deposit, orderId) => (await sql`
    INSERT INTO bookings (workspace_id, service_id, client_name, client_email, date, start_min, end_min, deposit_required, deposit_payment_intent)
    VALUES (${wid}, ${svc}, 'Casey Client', ${`sbd-client-${S}@example.com`}, CURRENT_DATE + ${14 + (n++)}::int, 600, 660, ${deposit}, ${orderId})
    RETURNING id`).rows[0].id;
  return { wid, booking };
}
const dep = (id) => sql`SELECT deposit_required, deposit_paid, deposit_paid_at, deposit_payment_intent FROM bookings WHERE id = ${id}`.then((r) => r.rows[0]);

async function run() {
  await ensureSchemaApplied();
  try {
    const A = await mkBiz('a');
    const B = await mkBiz('b');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] the client pays the deposit');
    const order1 = `ORDER_${S}_1`;
    const b1 = await A.booking(25, order1);
    let r = await squareSays(A.wid, { type: 'payment.created', orderId: order1, paymentId: 'sqpay_1', cents: 2500, status: 'APPROVED' });
    assert(r.statusCode === 200 && (await dep(b1)).deposit_paid_at === null, 'while the payment is only approved, nothing is recorded yet');
    r = await squareSays(A.wid, { orderId: order1, paymentId: 'sqpay_1', cents: 2500 });
    let d = await dep(b1);
    assert(r.statusCode === 200 && !!d.deposit_paid_at && Number(d.deposit_paid) === 25, `once it completes, the booking shows the $25 deposit as paid (paid ${d.deposit_paid}, at ${d.deposit_paid_at ? 'set' : 'empty'})`);
    assert(d.deposit_payment_intent === 'sqpay_1', 'and remembers the payment, which is what a refund needs');
    const stamped = d.deposit_paid_at.getTime();
    r = await squareSays(A.wid, { orderId: order1, paymentId: 'sqpay_1', cents: 2500 });
    r = await squareSays(A.wid, { orderId: order1, paymentId: 'sqpay_1', cents: 2500 });
    d = await dep(b1);
    assert(r.statusCode === 200 && d.deposit_paid_at.getTime() === stamped && Number(d.deposit_paid) === 25, 'Square repeating the event changes nothing');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] not the full deposit');
    const order2 = `ORDER_${S}_2`;
    const b2 = await A.booking(40, order2);
    r = await squareSays(A.wid, { orderId: order2, paymentId: 'sqpay_2', cents: 1000 });
    assert(r.statusCode === 200 && (await dep(b2)).deposit_paid_at === null && (await dep(b2)).deposit_payment_intent === order2, 'a $10 payment on a $40 deposit does not mark it paid');
    r = await squareSays(A.wid, { orderId: order2, paymentId: 'sqpay_2b', cents: 4000 });
    assert(!!(await dep(b2)).deposit_paid_at && Number((await dep(b2)).deposit_paid) === 40, 'the full $40 does');
    r = await squareSays(A.wid, { orderId: `ORDER_${S}_nobody`, paymentId: 'sqpay_x', cents: 500 });
    assert(r.statusCode === 200, 'a payment for an order Ivy never created is acknowledged and ignored');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] an invoice paid through Square');
    const order3 = `ORDER_${S}_3`;
    const inv = (await sql`INSERT INTO invoices (workspace_id, client_name, client_email, number, status, items, tax_rate, discount, sent_at, stripe_session_id)
      VALUES (${A.wid}, 'Casey Client', ${`sbd-client-${S}@example.com`}, ${`SBD-${S}`}, 'sent', ${JSON.stringify([{ id: 'li1', description: 'Session', quantity: 1, rate: 90 }])}::jsonb, 0, 0, NOW(), ${order3})
      RETURNING id`).rows[0].id;
    r = await squareSays(A.wid, { orderId: order3, paymentId: 'sqpay_3', cents: 9000 });
    const paid = (await sql`SELECT status, paid_amount FROM invoices WHERE id = ${inv}`).rows[0];
    assert(r.statusCode === 200 && paid.status === 'paid' && Number(paid.paid_amount) === 90, 'is still marked paid, as before');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] another business');
    const shared = `ORDER_${S}_shared`;
    const mine = await A.booking(30, shared);
    const theirs = await B.booking(30, shared);
    r = await squareSays(A.wid, { orderId: shared, paymentId: 'sqpay_4', cents: 3000 });
    assert(!!(await dep(mine)).deposit_paid_at && (await dep(theirs)).deposit_paid_at === null, "a payment to this business never marks another business's booking");
  } finally {
    for (const u of users) await sql`DELETE FROM users WHERE id = ${u}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
