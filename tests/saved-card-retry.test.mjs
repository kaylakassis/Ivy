// Trying a saved card again after it was refused.
//
// "Pay with my saved card" on an invoice charges the card with a key the
// payment provider uses to recognise a repeat: for 24 hours it replays its
// first answer for that key, and it rejects the key outright if the
// request no longer matches the first one. The key was the invoice and the
// amount only, so after one refusal:
//
//   - trying the same card again that day (after topping the account up)
//     replayed the old refusal without asking the bank
//   - trying a REPLACED card was rejected, because the request changed
//
// The provider here behaves like the real one on both counts.
//
//   [1] refused, then the same card again: the bank is asked again, paid
//   [2] refused, then a replaced card: charged on the new card, paid
//   [3] the charge went through but the answer was lost: the next tap finds
//       that same charge. One charge, invoice paid.
//   [4] two taps at once: one charge
//   [5] a second business's invoice for the same amount has its own key
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/saved-card-retry.test.mjs
import crypto from 'node:crypto';
process.env.STRIPE_SECRET_KEY = 'sk_test_saved_retry';
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { savedCardChargeKey } from '../api/_lib/savedCards.js';
import payHandler from '../api/invoice-pay/[token].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });

// ── The payment provider ──────────────────────────────────────────────
const bank = { refuses: new Set(), loseNextAnswer: false, slowMs: 0 };
const charges = [];                 // every charge the provider actually made
const asked = [];                   // every time the bank was actually asked
const seen = new Map();             // key -> { fingerprint, status, body }
let piN = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const method = init.method || 'GET';
  if (!/api\.stripe\.com/.test(u)) return json({ id: 'x' });
  if (/\/v1\/payment_intents$/.test(u) && method === 'POST') {
    const key = init.headers?.['Idempotency-Key'] || null;
    const p = new URLSearchParams(String(init.body || ''));
    const fingerprint = String(init.body || '');
    if (key && seen.has(key)) {
      const first = seen.get(key);
      if (first.fingerprint !== fingerprint) {
        return json({ error: { type: 'idempotency_error', message: 'Keys for idempotent requests can only be used with the same parameters they were first used with.' } }, 400);
      }
      return json(first.body, first.status);                     // replay, the bank is not asked
    }
    if (bank.slowMs) await new Promise((r) => setTimeout(r, bank.slowMs));
    if (key && seen.has(key)) return json(seen.get(key).body, seen.get(key).status);
    const pm = p.get('payment_method');
    asked.push({ pm, key });
    let status = 200, body;
    if (bank.refuses.has(pm)) {
      status = 402;
      body = { error: { type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds', message: 'Your card has insufficient funds.' } };
    } else {
      body = { id: `pi_retry_${++piN}`, status: 'succeeded', amount: Number(p.get('amount')), amount_received: Number(p.get('amount')),
        currency: p.get('currency'), customer: p.get('customer'), payment_method: pm, payment_method_types: ['card'],
        metadata: { invoice_id: p.get('metadata[invoice_id]'), workspace_id: p.get('metadata[workspace_id]'), client_id: p.get('metadata[client_id]') } };
      charges.push({ pm, amount: body.amount, invoice: body.metadata.invoice_id });
    }
    if (key) seen.set(key, { fingerprint, status, body });
    if (bank.loseNextAnswer) { bank.loseNextAnswer = false; throw Object.assign(new Error('fetch failed'), { name: 'TypeError' }); }
    return json(body, status);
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
    end(s) { this.body = s; return this; },
  };
}
let ipN = 1;
async function tap(inv) {
  const res = mkRes();
  await payHandler({ method: 'POST', query: { token: inv.raw }, body: { useSavedCard: true },
    headers: { host: 'www.joinivy.ai', origin: 'https://www.joinivy.ai', 'user-agent': 'test', 'x-forwarded-for': `198.25.0.${(ipN++ % 250) + 1}`, 'content-type': 'application/json' } }, res);
  return res;
}

const users = [];
async function mkBiz(label) {
  const owner = (await sql`INSERT INTO users (email, password_hash, name, terms_version, terms_accepted_at)
    VALUES (${`scr-${label}-${S}@example.com`}, 'x', ${label}, '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(owner);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner}, ${`Studio ${label}`}, 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, ${`Studio ${label}`}, ${`scr-${label}-${S}`})
    ON CONFLICT (workspace_id) DO UPDATE SET slug = ${`scr-${label}-${S}`}`;
  await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, payment_provider)
    VALUES (${wid}, ${`acct_scr_${label}_${S}`}, 'complete', 'stripe')`;
  const email = `scr-client-${label}-${S}@example.com`;
  const clientId = (await sql`INSERT INTO clients (workspace_id, name, email, stage, stripe_customer_id, payment_method_id, payment_method_brand, payment_method_last4, payment_method_exp_month, payment_method_exp_year)
    VALUES (${wid}, 'Casey Client', ${email}, 'active', ${`cus_scr_${label}`}, ${`pm_old_${label}`}, 'visa', '4242', 12, 2031) RETURNING id`).rows[0].id;
  let n = 0;
  const invoice = async (amount) => {
    const raw = crypto.randomBytes(24).toString('hex');
    // The link is one the client opened from their own portal (portal_link_*):
    // the emailed link alone may no longer charge a saved card
    // (tests/invoice-saved-card-proof.test.mjs).
    const id = (await sql`INSERT INTO invoices (workspace_id, client_id, client_name, client_email, number, status, items, tax_rate, discount, view_token_hash, sent_at, portal_link_hash, portal_link_at)
      VALUES (${wid}, ${clientId}, 'Casey Client', ${email}, ${`SCR-${label}-${++n}`}, 'sent', ${JSON.stringify([{ id: 'li1', description: 'Session', quantity: 1, rate: amount }])}::jsonb, 0, 0, ${sha(raw)}, NOW(), ${sha(raw)}, NOW())
      RETURNING id`).rows[0].id;
    return { id, raw };
  };
  return { wid, clientId, invoice, card: `pm_old_${label}` };
}
const row = (id) => sql`SELECT status, paid_amount, stripe_payment_intent, saved_card_attempts FROM invoices WHERE id = ${id}`.then((r) => r.rows[0]);
const chargesFor = (id) => charges.filter((c) => c.invoice === id);

async function run() {
  await ensureSchemaApplied();
  try {
    const A = await mkBiz('a');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] refused, then the same card again');
    const inv1 = await A.invoice(80);
    bank.refuses.add(A.card);
    let r = await tap(inv1);
    assert(r.statusCode === 402 && r.body?.code === 'saved_card_declined' && (await row(inv1.id)).status === 'sent', `the card is refused and the invoice stays unpaid (${r.statusCode})`);
    bank.refuses.delete(A.card);                       // the client tops their account up
    const askedBefore = asked.length;
    r = await tap(inv1);
    assert(asked.length === askedBefore + 1, 'the next tap asks the bank again (it used to replay the old refusal)');
    assert(r.statusCode === 200 && r.body?.paid === true && (await row(inv1.id)).status === 'paid', `and the invoice is paid (${r.statusCode} ${JSON.stringify(r.body).slice(0, 80)})`);
    assert(chargesFor(inv1.id).length === 1 && chargesFor(inv1.id)[0].amount === 8000, 'with exactly one $80 charge');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] refused, then a replaced card');
    const inv2 = await A.invoice(60);
    bank.refuses.add(A.card);
    r = await tap(inv2);
    assert(r.statusCode === 402, 'the old card is refused');
    await sql`UPDATE clients SET payment_method_id = 'pm_new_a', payment_method_last4 = '1881' WHERE id = ${A.clientId}`;
    r = await tap(inv2);
    assert(r.statusCode === 200 && r.body?.paid === true, `the replaced card is charged (${r.statusCode} ${JSON.stringify(r.body).slice(0, 110)})`);
    assert(chargesFor(inv2.id).length === 1 && chargesFor(inv2.id)[0].pm === 'pm_new_a', 'once, on the new card');
    bank.refuses.delete(A.card);

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] charged, but the answer was lost');
    const inv3 = await A.invoice(45);
    bank.loseNextAnswer = true;
    r = await tap(inv3);
    assert(r.statusCode === 402 && chargesFor(inv3.id).length === 1, 'the client is told it did not go through, though the provider did charge the card');
    assert(/try again/i.test(r.body?.error || '') && !/fetch failed/i.test(r.body?.error || '') && !/[—–]/.test(r.body?.error || ''), `in plain words (${r.body?.error})`);
    assert((await row(inv3.id)).saved_card_attempts === 0, 'that is not counted as a refusal');
    r = await tap(inv3);
    assert(r.statusCode === 200 && r.body?.paid === true && (await row(inv3.id)).status === 'paid', 'the next tap finds that same charge and marks the invoice paid');
    assert(chargesFor(inv3.id).length === 1, 'the card was charged ONCE, not twice');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] two taps at once');
    const inv4 = await A.invoice(30);
    bank.slowMs = 150;
    const both = await Promise.all([tap(inv4), tap(inv4)]);
    bank.slowMs = 0;
    assert(chargesFor(inv4.id).length === 1, `one charge (statuses ${both.map((b) => b.statusCode).join(', ')})`);
    assert((await row(inv4.id)).status === 'paid' && Number((await row(inv4.id)).paid_amount) === 30, 'and the invoice is paid once, for $30');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[5] the key');
    const k = (o) => savedCardChargeKey({ invoiceId: 'inv1', amountCents: 5000, paymentMethodId: 'pm_1', attempt: 0, ...o });
    assert(k() === k({}) && k() !== k({ attempt: 1 }) && k() !== k({ paymentMethodId: 'pm_2' }) && k() !== k({ amountCents: 4000 }) && k() !== k({ invoiceId: 'inv2' }),
      'changes with the invoice, the amount, the card and the count of refusals, and with nothing else');
    const B = await mkBiz('b');
    const invB = await B.invoice(80);
    r = await tap(invB);
    assert(r.statusCode === 200 && r.body?.paid === true && chargesFor(invB.id).length === 1 && chargesFor(invB.id)[0].pm === B.card, "another business's invoice for the same amount is charged on its own");
  } finally {
    for (const u of users) await sql`DELETE FROM users WHERE id = ${u}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
