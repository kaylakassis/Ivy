// A PayPal capture only counts as a booking deposit when it covers it.
//
// applyPaymentToInvoice marked the whole deposit paid for any completed
// capture that carried the booking's reference, without looking at how much
// was captured. The order Ivy opens is for the right amount, so this needs
// a capture that is not that order's (or a deposit raised after the link
// went out); either way a $1.00 capture must not settle a $25.00 deposit.
// The Square path already had this check.
//
//   [1] a capture for less than the deposit is not recorded as the deposit
//   [2] nor is the right number in the wrong currency
//   [3] the full amount is, once; a repeat is a no-op
//   [4] a business in another currency: its own currency settles it
//
// Run: node --import ./tests/bootstrap.mjs ./tests/paypal-deposit-amount.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { applyPaymentToInvoice } from '../api/_lib/paypalApply.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

async function run() {
  await ensureSchemaApplied();
  const tag = `ppd-${Date.now()}-${Math.floor(Math.random() * 1e4)}`;
  const mk = async (label, currency) => {
    const uid = (await sql`INSERT INTO users (email, password_hash, terms_version, terms_accepted_at)
      VALUES (${`${tag}-${label}@example.com`}, 'x', '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    const wid = (await sql`INSERT INTO workspaces (owner_id) VALUES (${uid}) RETURNING id`).rows[0].id;
    await sql`INSERT INTO finance_settings (workspace_id, payment_provider, paypal_merchant_id, currency)
      VALUES (${wid}, 'paypal', ${`M-${tag}-${label}`}, ${currency})
      ON CONFLICT (workspace_id) DO UPDATE SET payment_provider = 'paypal', currency = ${currency}`;
    const bid = (await sql`INSERT INTO bookings (workspace_id, client_name, client_email, date, start_min, end_min, deposit_required)
      VALUES (${wid}, 'Dee', 'dee@example.com', CURRENT_DATE + 3, 600, 660, 25) RETURNING id`).rows[0].id;
    return { uid, wid, bid };
  };
  const booking = async (id) => (await sql`SELECT deposit_paid, deposit_paid_at, deposit_payment_intent FROM bookings WHERE id = ${id}`).rows[0];
  const capture = (b, over) => applyPaymentToInvoice({
    workspaceId: b.wid,
    parsed: { type: 'checkout.completed', status: 'paid', metadata: { invoice_id: `bookdep_${b.bid}` }, paymentId: 'CAP-SHORT', amountCents: 100, currency: 'USD', ...over },
  });
  const A = await mk('usd', 'USD');
  const B = await mk('eur', 'EUR');
  try {
    console.log('\n[1] a $1.00 capture against a $25.00 deposit');
    let out = await capture(A, {});
    let b = await booking(A.bid);
    assert(b.deposit_paid_at === null && Number(b.deposit_paid) === 0, `the deposit is NOT marked paid (${out}, paid ${b.deposit_paid})`);
    assert(out !== 'deposit-paid' && out !== 'deposit-already-paid', `and the caller is not told it was (${out})`);
    out = await capture(A, { amountCents: 0, paymentId: 'CAP-ZERO' });
    assert((await booking(A.bid)).deposit_paid_at === null, `nor for a capture with no amount (${out})`);

    console.log('\n[2] the right number, the wrong currency');
    out = await capture(A, { amountCents: 2500, currency: 'JPY', paymentId: 'CAP-JPY' });
    assert((await booking(A.bid)).deposit_paid_at === null, `2500 yen does not settle a $25.00 deposit (${out})`);

    console.log('\n[3] the full amount');
    out = await capture(A, { amountCents: 2500, paymentId: 'CAP-FULL' });
    b = await booking(A.bid);
    assert(out === 'deposit-paid' && Number(b.deposit_paid) === 25 && !!b.deposit_paid_at && b.deposit_payment_intent === 'CAP-FULL', `settles it and keeps the capture id (${out})`);
    out = await capture(A, { amountCents: 2500, paymentId: 'CAP-FULL' });
    assert(out === 'deposit-already-paid', `a repeat is a no-op (${out})`);
    out = await capture(A, { amountCents: 100, paymentId: 'CAP-LATE' });
    assert(out === 'deposit-already-paid' && (await booking(A.bid)).deposit_payment_intent === 'CAP-FULL', 'a later short capture changes nothing');

    console.log('\n[4] a business that charges in euros');
    out = await capture(B, { amountCents: 2500, currency: 'USD', paymentId: 'CAP-B-USD' });
    assert((await booking(B.bid)).deposit_paid_at === null, `dollars do not settle its deposit (${out})`);
    out = await capture(B, { amountCents: 2499, currency: 'EUR', paymentId: 'CAP-B-EUR' });
    assert(out === 'deposit-paid' && !!(await booking(B.bid)).deposit_paid_at, `euros do, with a cent of rounding allowed (${out})`);
  } finally {
    await sql`DELETE FROM workspaces WHERE id IN (${A.wid}, ${B.wid})`;
    await sql`DELETE FROM users WHERE id IN (${A.uid}, ${B.uid})`;
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
