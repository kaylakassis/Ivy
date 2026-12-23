// Voiding an invoice closes its open card payment page.
//
// When the client opens "Pay", a payment page is created at the payment
// provider and stays payable there until it is closed, whatever the
// invoice says afterwards. Voiding the invoice did not close it, so the
// client could finish paying a voided invoice: the money landed on an
// invoice that said nothing was owed.
//
// The provider here keeps each page's state like the real one (open,
// expired, paid, or a bank debit under way).
//
//   [1] void with a page open: the page is closed at the provider on the
//       business's own account, the invoice is voided, and the page can no
//       longer be paid
//   [2] the page was paid a moment ago (confirmation not here yet): the
//       void is refused and the invoice shows as paid
//   [3] a bank debit from that page is under way: the void is refused
//   [4] no page was ever opened: voided as before, nothing asked of the
//       provider
//   [5] the assistant's void goes through the same check
//
// Run with: node --import ./tests/bootstrap.mjs ./tests/void-closes-open-checkout.test.mjs
process.env.STRIPE_SECRET_KEY = 'sk_test_void_open';
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import voidHandler from '../api/invoices/void.js';
import { voidInvoiceCore } from '../api/_lib/invoiceActions.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = Date.now();
const HOST = 'www.joinivy.ai';

// ── The payment provider's pages ──────────────────────────────────────
const pages = {};                 // id -> { state: 'open'|'expired'|'paid'|'debit', invoiceId, wid, amount, acct }
const providerCalls = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const asSession = (id, p) => ({
  id, mode: 'payment', amount_total: p.amount, currency: 'usd', payment_method_types: p.state === 'debit' ? ['us_bank_account'] : ['card'],
  status: p.state === 'open' ? 'open' : p.state === 'expired' ? 'expired' : 'complete',
  payment_status: p.state === 'paid' ? 'paid' : 'unpaid',
  payment_intent: `pi_${id}`,
  metadata: { invoice_id: p.invoiceId, workspace_id: p.wid },
});
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const method = init.method || 'GET';
  if (!/api\.stripe\.com/.test(u)) return json({ id: 'x' });
  const acct = init.headers?.['Stripe-Account'] || null;
  let m = u.match(/\/v1\/checkout\/sessions\/([^/?]+)\/expire$/);
  if (m && method === 'POST') {
    providerCalls.push({ op: 'expire', id: m[1], acct });
    const p = pages[m[1]];
    if (!p) return json({ error: { message: 'No such checkout.session' } }, 404);
    if (p.state !== 'open') return json({ error: { message: 'Only Checkout Sessions with a status in ["open"] can be expired.' } }, 400);
    p.state = 'expired';
    return json(asSession(m[1], p));
  }
  m = u.match(/\/v1\/checkout\/sessions\/([^/?]+)(\?.*)?$/);
  if (m && method === 'GET') {
    providerCalls.push({ op: 'read', id: m[1], acct });
    const p = pages[m[1]];
    return p ? json(asSession(m[1], p)) : json({ error: { message: 'No such checkout.session' } }, 404);
  }
  return json({ id: 'x', data: [] });
};
// The client finishing the page: only an open page can be paid.
const clientPays = (id) => { if (pages[id].state !== 'open') return false; pages[id].state = 'paid'; return true; };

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
async function voidIt(biz, id) {
  const res = mkRes();
  await voidHandler({ method: 'POST', url: '/api/invoices/void', query: {}, body: { id },
    headers: { 'content-type': 'application/json', origin: `https://${HOST}`, host: HOST, 'x-forwarded-for': '198.27.0.5', 'user-agent': 'VoidKit', cookie: biz.cookie } }, res);
  return res;
}

const users = [];
async function mkBiz(label) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`vco-${label}-${S}@example.com`}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  users.push(u);
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0].id;
  const acct = `acct_vco_${label}_${S}`;
  await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, payment_provider)
    VALUES (${wid}, ${acct}, 'complete', 'stripe')`;
  let n = 0;
  const invoice = async (amount, pageState = null) => {
    const number = `VCO-${label}-${++n}`;
    const id = (await sql`INSERT INTO invoices (workspace_id, client_name, client_email, number, status, items, tax_rate, discount, sent_at)
      VALUES (${wid}, 'Casey Client', ${`vco-client-${S}@example.com`}, ${number}, 'sent', ${JSON.stringify([{ id: 'li1', description: 'Session', quantity: 1, rate: amount }])}::jsonb, 0, 0, NOW())
      RETURNING id`).rows[0].id;
    let page = null;
    if (pageState) {
      page = `cs_test_vco_${label}_${n}_${S}`;
      pages[page] = { state: pageState, invoiceId: id, wid, amount: amount * 100, acct };
      await sql`UPDATE invoices SET stripe_session_id = ${page} WHERE id = ${id}`;
    }
    return { id, page };
  };
  return { u, wid, acct, invoice, cookie: `ivy_session=${signSession(u)}` };
}
const row = (id) => sql`SELECT status, paid_amount, payment_processing_at FROM invoices WHERE id = ${id}`.then((r) => r.rows[0]);

async function run() {
  await ensureSchemaApplied();
  try {
    const A = await mkBiz('a');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[1] void with a payment page open');
    const inv1 = await A.invoice(120, 'open');
    let r = await voidIt(A, inv1.id);
    assert(r.statusCode === 200 && (await row(inv1.id)).status === 'voided', `the invoice is voided (${r.statusCode})`);
    const closed = providerCalls.find((c) => c.op === 'expire' && c.id === inv1.page);
    assert(!!closed && closed.acct === A.acct, "its payment page was closed at the provider, on this business's own account");
    assert(pages[inv1.page].state === 'expired' && clientPays(inv1.page) === false, 'so the client can no longer pay it (they used to be able to)');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[2] the page was paid a moment ago');
    const inv2 = await A.invoice(80, 'open');
    clientPays(inv2.page);                                  // paid at the provider; the confirmation has not arrived
    r = await voidIt(A, inv2.id);
    assert(r.statusCode === 400 && /paid a moment ago/.test(r.body?.error || '') && !/[—–]/.test(r.body?.error || ''), `the void is refused in plain words (${r.statusCode} ${r.body?.error})`);
    const paid = await row(inv2.id);
    assert(paid.status === 'paid' && Number(paid.paid_amount) === 80, 'and the invoice shows as paid, $80');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[3] a bank debit is under way');
    const inv3 = await A.invoice(200, 'debit');
    r = await voidIt(A, inv3.id);
    const settling = await row(inv3.id);
    assert(r.statusCode === 400 && /bank payment/.test(r.body?.error || ''), `the void is refused (${r.statusCode} ${r.body?.error})`);
    assert(settling.status === 'sent' && !!settling.payment_processing_at && pages[inv3.page].state === 'debit', 'the invoice stays as it is, marked as payment on its way');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[4] no payment page');
    const inv4 = await A.invoice(50);
    const before = providerCalls.length;
    r = await voidIt(A, inv4.id);
    assert(r.statusCode === 200 && (await row(inv4.id)).status === 'voided' && providerCalls.length === before, 'voided as before, and nothing is asked of the provider');
    const inv4b = await A.invoice(50);
    await sql`UPDATE invoices SET stripe_session_id = 'ORDER-9XY12345' WHERE id = ${inv4b.id}`;   // paid another way (not a card page)
    r = await voidIt(A, inv4b.id);
    assert(r.statusCode === 200 && providerCalls.length === before, 'an invoice started with another payment method is voided without asking either');
    const inv4c = await A.invoice(50, 'expired');
    r = await voidIt(A, inv4c.id);
    assert(r.statusCode === 200 && (await row(inv4c.id)).status === 'voided', 'a page that had already expired does not get in the way');

    // ════════════════════════════════════════════════════════════════
    console.log('\n[5] the same rule for every caller');
    const inv5 = await A.invoice(75, 'open');
    await voidInvoiceCore({ workspaceId: A.wid, id: inv5.id });
    assert(pages[inv5.page].state === 'expired' && (await row(inv5.id)).status === 'voided', 'a void from the assistant closes the page too');
    const B = await mkBiz('b');
    const theirs = await B.invoice(60, 'open');
    r = await voidIt(A, theirs.id);
    assert(r.statusCode === 400 && pages[theirs.page].state === 'open' && (await row(theirs.id)).status === 'sent', "another business's invoice and its page are not touched");
  } finally {
    for (const u of users) await sql`DELETE FROM users WHERE id = ${u}`.catch(() => {});
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
run().catch((e) => { console.error(e); process.exit(1); });
