// A PayPal payment finds its invoice.
//
// PayPal allows 127 characters in an order's custom_id. Ivy stringified
// the whole metadata object and cut it at 127. For an invoice that JSON is
// 135 characters, for a booking deposit over 200, so it was cut mid-string,
// could not be parsed when the payment came back, and the payment was
// dropped as "no invoice": the client paid, the invoice stayed unpaid.
//
//   [1] the reference sent to PayPal is short, whole, and names the invoice
//   [2] a real order made by the adapter carries it
//   [3] that reference, coming back on the payment event, marks the real
//       invoice paid and records a booking deposit
//   [4] an order opened before this fix (cut-off reference) is still matched
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/paypal-order-reference.test.mjs
process.env.PAYPAL_CLIENT_ID = 'test-client';
process.env.PAYPAL_CLIENT_SECRET = 'test-secret';
process.env.PAYPAL_PARTNER_ID = 'test-partner';
process.env.APP_URL ||= 'https://www.joinivy.ai';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import {
  createCheckoutSession, parseWebhookEvent, paypalOrderReference, parsePaypalReference,
} from '../api/_lib/payments/paypal.js';
import { applyPaymentToInvoice } from '../api/_lib/paypalApply.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();

// PayPal's API, mocked: remember the order that was created.
const orders = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (/\/v1\/oauth2\/token/.test(u)) return json({ access_token: 'tok', expires_in: 3600 });
  if (/\/v2\/checkout\/orders$/.test(u)) {
    const body = JSON.parse(String(init.body));
    orders.push(body);
    return json({ id: `ORDER-${orders.length}`, links: [{ rel: 'payer-action', href: 'https://www.paypal.com/checkoutnow?token=x' }, { rel: 'approve', href: 'https://www.paypal.com/checkoutnow?token=x' }] }, 201);
  }
  return json({ id: 'x' });
};

async function run() {
  await ensureSchemaApplied();
  const merchant = `MERCH-${S}`;
  const uid = (await sql`INSERT INTO users (email, password_hash, terms_version, terms_accepted_at)
    VALUES (${`ppref-${S}@example.com`}, 'x', '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id) VALUES (${uid}) RETURNING id`).rows[0].id;
  await sql`INSERT INTO finance_settings (workspace_id, payment_provider, paypal_merchant_id)
    VALUES (${wid}, 'paypal', ${merchant})
    ON CONFLICT (workspace_id) DO UPDATE SET payment_provider = 'paypal', paypal_merchant_id = ${merchant}`;
  const inv = (await sql.query(
    `INSERT INTO invoices (workspace_id, number, client_name, issue_date, due_date, items, status)
     VALUES ($1,$2,'Casey',CURRENT_DATE,CURRENT_DATE,$3::jsonb,'sent') RETURNING id, number`,
    [wid, 'INV-1001', JSON.stringify([{ id: 'l1', description: 'Session', quantity: 1, rate: 100 }])],
  )).rows[0];
  const bookingId = (await sql`INSERT INTO bookings (workspace_id, client_name, date, start_min, end_min, deposit_required)
    VALUES (${wid}, 'Casey', CURRENT_DATE + 3, 600, 660, 25) RETURNING id`).rows[0].id;
  const settings = { paypalMerchantId: merchant, paypalEnvironment: 'sandbox', workspaceId: wid };
  // Exactly what the invoice pay link and the booking page pass in.
  const invoiceMeta = { invoice_id: inv.id, invoice_number: inv.number, workspace_id: wid };
  const depositMeta = { invoice_id: `bookdep_${bookingId}`, booking_id: bookingId, workspace_id: wid, client_id: uid };

  try {
    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] the reference');
    assert(JSON.stringify(invoiceMeta).length > 127 && JSON.stringify(depositMeta).length > 127, 'the full metadata really is longer than PayPal allows (the old cut would land mid-string)');
    for (const [label, meta] of [['invoice', invoiceMeta], ['booking deposit', depositMeta]]) {
      const ref = paypalOrderReference(meta);
      let parsed = null; try { parsed = JSON.parse(ref); } catch { /* stays null */ }
      assert(ref.length <= 127, `${label}: ${ref.length} characters, within PayPal's 127`);
      assert(parsed?.invoice_id === meta.invoice_id && Object.keys(parsed).length === 1, `${label}: whole JSON that names the invoice and nothing else`);
    }
    let threw = false;
    try { paypalOrderReference({ invoice_id: 'x'.repeat(200) }); } catch { threw = true; }
    assert(threw, 'a reference that would not fit is refused, never cut');
    assert(paypalOrderReference({ note: 'no invoice' }) === '{"note":"no invoice"}', 'metadata with no invoice id that fits is sent as it is');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] an order made by the adapter carries it');
    const made = await createCheckoutSession({ workspaceId: wid, settings, amountCents: 10000, currency: 'USD', description: 'Invoice INV-1001', metadata: invoiceMeta, successUrl: 'https://x/ok', cancelUrl: 'https://x/no' });
    const sentRef = orders.at(-1)?.purchase_units?.[0]?.custom_id;
    assert(!!made?.url && typeof sentRef === 'string' && sentRef.length <= 127, `order created with a reference of ${sentRef?.length} characters`);
    assert(JSON.parse(sentRef).invoice_id === inv.id, 'the reference on the order is the invoice id');
    await createCheckoutSession({ workspaceId: wid, settings, amountCents: 2500, currency: 'USD', description: 'Deposit', metadata: depositMeta, successUrl: 'https://x/ok', cancelUrl: 'https://x/no' });
    const depRef = orders.at(-1).purchase_units[0].custom_id;
    assert(JSON.parse(depRef).invoice_id === `bookdep_${bookingId}`, 'a deposit order carries its booking reference');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] the payment coming back is applied');
    const event = (customId, captureId, value) => ({ event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: { id: captureId, custom_id: customId, amount: { value, currency_code: 'USD' }, payee: { merchant_id: merchant } } });
    let parsed = parseWebhookEvent(event(sentRef, `CAP-INV-${S}`, '100.00'));
    assert(parsed?.metadata?.invoice_id === inv.id, 'the payment event is read back to the invoice id');
    let out = await applyPaymentToInvoice({ workspaceId: wid, parsed });
    let row = (await sql`SELECT status, paid_method FROM invoices WHERE id = ${inv.id}`).rows[0];
    assert(out === 'paid' && row.status === 'paid' && row.paid_method === 'paypal', `the invoice is marked paid (${out}, ${row.status})`);
    parsed = parseWebhookEvent(event(depRef, `CAP-DEP-${S}`, '25.00'));
    out = await applyPaymentToInvoice({ workspaceId: wid, parsed });
    const dep = (await sql`SELECT deposit_paid, deposit_paid_at FROM bookings WHERE id = ${bookingId}`).rows[0];
    assert(out === 'deposit-paid' && Number(dep.deposit_paid) === 25 && !!dep.deposit_paid_at, `the booking deposit is recorded (${out})`);

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] an order opened before this fix');
    const inv2 = (await sql.query(
      `INSERT INTO invoices (workspace_id, number, client_name, issue_date, due_date, items, status)
       VALUES ($1,$2,'Casey',CURRENT_DATE,CURRENT_DATE,$3::jsonb,'sent') RETURNING id`,
      [wid, 'INV-1002', JSON.stringify([{ id: 'l1', description: 'Session', quantity: 1, rate: 60 }])],
    )).rows[0];
    const cut = JSON.stringify({ invoice_id: inv2.id, invoice_number: 'INV-1002', workspace_id: wid }).slice(0, 127);
    let old = null; try { old = JSON.parse(cut); } catch { /* the old bug */ }
    assert(old === null, 'the old cut-off reference is not valid JSON (this is what used to be dropped)');
    assert(parsePaypalReference(cut).invoice_id === inv2.id, 'the invoice id is still recovered from it');
    out = await applyPaymentToInvoice({ workspaceId: wid, parsed: parseWebhookEvent(event(cut, `CAP-OLD-${S}`, '60.00')) });
    assert(out === 'paid' && (await sql`SELECT status FROM invoices WHERE id = ${inv2.id}`).rows[0].status === 'paid', 'a payment on an order opened before the fix is applied too');
    assert(JSON.stringify(parsePaypalReference('')) === '{}' && JSON.stringify(parsePaypalReference('not json at all')) === '{}' && JSON.stringify(parsePaypalReference('"a string"')) === '{}', 'anything unusable reads as nothing, never an error');
    assert(await applyPaymentToInvoice({ workspaceId: wid, parsed: parseWebhookEvent(event('garbage', `CAP-BAD-${S}`, '5.00')) }) === 'no-invoice', 'and a payment with no usable reference is still not applied to anything');
  } finally {
    await sql`DELETE FROM users WHERE id = ${uid}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
