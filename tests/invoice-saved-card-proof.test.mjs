// The emailed invoice link cannot charge the client's saved card.
//
// Whoever held the link (a forwarded email, the business owner's own copy)
// saw "Pay with Visa 4242" and could charge the client's saved card with
// one request. Now the saved card is shown and charged only when the
// request proves it is the client: their own signed-in account, or a link
// just made from their signed-in portal. Paying with a card typed in at
// checkout stays open to anyone with the link.
//
//   [1] link only: the saved card is not shown and cannot be charged
//   [2] signed in as someone else (the owner, another client): the same
//   [3] an operator "viewing as" the client cannot spend the card
//   [4] link only can still pay by typing a card
//   [5] signed in as the client: shown, and one tap pays
//   [6] a link opened from the client's portal works without a sign-in,
//       for a short while only
//   [7] a session from before a password change does not count
//
// Run: node --import ./tests/bootstrap.mjs ./tests/invoice-saved-card-proof.test.mjs
import crypto from 'node:crypto';
process.env.STRIPE_SECRET_KEY = 'sk_test_saved_card_proof';
process.env.APP_URL ||= 'https://www.joinivy.ai';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { outbound } from './_lib/outbound.mjs';
import payHandler from '../api/invoice-pay/[token].js';
import viewHandler from '../api/invoice-view/[token].js';
import accessLinkHandler from '../api/me/invoices/[id]/access-link.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

// Stripe: every off-session charge succeeds; Checkout returns a url.
const stripe = [];
outbound.answer('api.stripe.com', (url, init) => {
  const method = String(init.method || 'GET').toUpperCase();
  const p = new URLSearchParams(String(init.body || ''));
  stripe.push({ path: url.pathname, method, params: p });
  if (url.pathname === '/v1/payment_intents' && method === 'POST') {
    return { body: {
      id: `pi_proof_${stripe.length}`, status: 'succeeded', amount: Number(p.get('amount')), amount_received: Number(p.get('amount')),
      currency: p.get('currency'), customer: p.get('customer'), payment_method: p.get('payment_method'), payment_method_types: ['card'],
      metadata: { invoice_id: p.get('metadata[invoice_id]'), workspace_id: p.get('metadata[workspace_id]'), client_id: p.get('metadata[client_id]') },
    } };
  }
  if (url.pathname === '/v1/checkout/sessions' && method === 'POST') return { body: { id: `cs_proof_${stripe.length}`, url: 'https://checkout.stripe.com/c/pay/cs_proof' } };
  return { body: {} };
});
const charges = () => stripe.filter((c) => c.path === '/v1/payment_intents' && c.method === 'POST').length;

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
const hdrs = (extra = {}) => ({ host: 'www.joinivy.ai', origin: 'https://www.joinivy.ai', 'user-agent': 'test', 'content-type': 'application/json', 'x-forwarded-for': `198.18.49.${(ipN++ % 250) + 1}`, ...extra });
const as = (uid, claims) => (uid ? { cookie: `ivy_session=${signSession(uid, claims)}` } : {});
async function pay(token, body, headers = {}) {
  const res = mkRes();
  await payHandler({ method: 'POST', headers: hdrs(headers), query: { token }, body }, res);
  return res;
}
async function view(token, headers = {}) {
  const res = mkRes();
  await viewHandler({ method: 'GET', headers: hdrs(headers), query: { token } }, res);
  return res;
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const settle = (ms = 300) => new Promise((r) => setTimeout(r, ms));

async function run() {
  await ensureSchemaApplied();
  const tag = `scp-${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const mkUser = async (label) => (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`${tag}-${label}@example.com`}, 'x', ${label}, NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const owner = await mkUser('owner');
  const clientUser = await mkUser('client');
  const otherUser = await mkUser('other');
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${owner}, 'Proof Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug) VALUES (${wid}, 'Proof Studio', ${`proof-${tag}`})`;
  await sql`INSERT INTO finance_settings (workspace_id, stripe_connect_user_id, stripe_onboarding_status, payment_provider)
    VALUES (${wid}, ${`acct_${tag}`}, 'complete', 'stripe')`;
  const clientEmail = `${tag}-client@example.com`;
  const client = (await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id, stripe_customer_id,
      payment_method_id, payment_method_brand, payment_method_last4, payment_method_exp_month, payment_method_exp_year)
    VALUES (${wid}, 'Casey Client', ${clientEmail}, 'active', ${clientUser}, 'cus_proof', 'pm_proof', 'visa', '4242', 12, 2031) RETURNING id`).rows[0].id;
  // A second client of the same business, signed in as themselves.
  await sql`INSERT INTO clients (workspace_id, name, email, stage, user_id) VALUES (${wid}, 'Other Client', ${`${tag}-other@example.com`}, 'active', ${otherUser})`;
  let n = 0;
  const mkInvoice = async (amount = 80) => {
    const raw = crypto.randomBytes(24).toString('hex');
    const id = (await sql`INSERT INTO invoices (workspace_id, client_id, client_name, client_email, number, status, items, tax_rate, discount, view_token_hash, sent_at)
      VALUES (${wid}, ${client}, 'Casey Client', ${clientEmail}, ${`INV-${tag}-${++n}`}, 'sent', ${JSON.stringify([{ id: 'li1', description: 'Session', quantity: 1, rate: amount }])}::jsonb, 0, 0, ${sha(raw)}, NOW())
      RETURNING id`).rows[0].id;
    return { id, raw };
  };
  const status = async (id) => (await sql`SELECT status FROM invoices WHERE id = ${id}`).rows[0].status;

  console.log('\n[1] the link alone');
  const inv = await mkInvoice();
  let v = await view(inv.raw);
  assert(v.statusCode === 200 && v.body.invoice.savedCard === null, `the saved card is not shown (${JSON.stringify(v.body?.invoice?.savedCard)})`);
  assert(v.body.invoice.paymentEnabled === true, 'the invoice can still be paid by card');
  let r = await pay(inv.raw, { useSavedCard: true });
  assert(r.statusCode === 403 && r.body?.code === 'saved_card_sign_in', `charging the saved card is refused (${r.statusCode} ${JSON.stringify(r.body)})`);
  assert(/saved card/.test(r.body?.error || '') && !/[—–]/.test(r.body?.error || ''), 'plain message, no em or en dash');
  assert(charges() === 0 && (await status(inv.id)) === 'sent', 'the card was not charged and the invoice is still unpaid');

  console.log('\n[2] signed in as someone else');
  for (const [who, uid] of [['the business owner', owner], ['another client of the business', otherUser]]) {
    v = await view(inv.raw, as(uid));
    r = await pay(inv.raw, { useSavedCard: true }, as(uid));
    assert(v.body?.invoice?.savedCard === null && r.statusCode === 403, `${who}: not shown, refused (${r.statusCode})`);
  }
  assert(charges() === 0 && (await status(inv.id)) === 'sent', 'still no charge');

  console.log('\n[3] an operator viewing as the client');
  v = await view(inv.raw, as(clientUser, { imp: owner }));
  r = await pay(inv.raw, { useSavedCard: true }, as(clientUser, { imp: owner }));
  assert(v.body?.invoice?.savedCard === null && r.statusCode === 403 && charges() === 0, `not shown, refused (${r.statusCode})`);

  console.log('\n[4] the link alone can still pay with a typed card');
  r = await pay(inv.raw, {});
  assert(r.statusCode === 200 && /checkout\.stripe\.com/.test(r.body?.url || ''), `checkout opens (${r.statusCode} ${JSON.stringify(r.body)})`);
  assert(charges() === 0, 'and nothing was charged to the saved card');

  console.log('\n[5] signed in as the client');
  v = await view(inv.raw, as(clientUser));
  assert(v.body?.invoice?.savedCard?.last4 === '4242', 'the saved card is shown');
  r = await pay(inv.raw, { useSavedCard: true }, { ...as(clientUser), origin: 'https://evil.example' });
  assert(r.statusCode === 403 && charges() === 0, `a request from another site with the client's cookie is refused (${r.statusCode})`);
  r = await pay(inv.raw, { useSavedCard: true }, as(clientUser));
  assert(r.statusCode === 200 && r.body?.paid === true, `one tap pays (${r.statusCode} ${JSON.stringify(r.body)})`);
  assert(charges() === 1 && (await status(inv.id)) === 'paid', 'one charge, invoice paid');
  await settle();

  console.log('\n[6] a link opened from the client\'s own portal');
  const inv2 = await mkInvoice(60);
  let w = mkRes();
  await accessLinkHandler({ method: 'POST', headers: hdrs(as(otherUser)), query: { id: inv2.id } }, w);
  assert(w.statusCode === 404, `another client cannot make a link for this invoice (${w.statusCode})`);
  w = mkRes();
  await accessLinkHandler({ method: 'POST', headers: hdrs(as(clientUser)), query: { id: inv2.id } }, w);
  const portalToken = decodeURIComponent(String(w.body?.url || '').split('/invoice/')[1] || '');
  assert(w.statusCode === 200 && portalToken.length >= 16, 'the portal makes a fresh link');
  v = await view(inv2.raw);
  assert(v.statusCode === 404, 'the emailed link stops working once the portal link exists (as before)');
  v = await view(portalToken);
  assert(v.body?.invoice?.savedCard?.last4 === '4242', 'the portal link shows the saved card with no sign-in (the app opens it in the phone browser)');
  // Half an hour later the same link is an ordinary link again.
  await sql`UPDATE invoices SET portal_link_at = NOW() - INTERVAL '31 minutes' WHERE id = ${inv2.id}`;
  v = await view(portalToken);
  r = await pay(portalToken, { useSavedCard: true });
  assert(v.body?.invoice?.savedCard === null && r.statusCode === 403 && charges() === 1, `after 30 minutes it no longer can (${r.statusCode})`);
  // A link the owner sends afterwards is not a portal link, however recent the stamp.
  const resent = crypto.randomBytes(24).toString('hex');
  await sql`UPDATE invoices SET view_token_hash = ${sha(resent)}, portal_link_at = NOW() WHERE id = ${inv2.id}`;
  r = await pay(resent, { useSavedCard: true });
  assert(r.statusCode === 403 && charges() === 1, `a link sent again by the business cannot (${r.statusCode})`);
  await sql`UPDATE invoices SET view_token_hash = ${sha(portalToken)} WHERE id = ${inv2.id}`;
  r = await pay(portalToken, { useSavedCard: true });
  assert(r.statusCode === 200 && r.body?.paid === true && charges() === 2, `inside the 30 minutes one tap pays (${r.statusCode} ${JSON.stringify(r.body)})`);
  await settle();

  console.log('\n[7] a session from before a password change');
  const inv3 = await mkInvoice(40);
  const oldCookie = as(clientUser);
  await sql`UPDATE users SET password_changed_at = NOW() + INTERVAL '1 minute' WHERE id = ${clientUser}`;
  v = await view(inv3.raw, oldCookie);
  r = await pay(inv3.raw, { useSavedCard: true }, oldCookie);
  assert(v.body?.invoice?.savedCard === null && r.statusCode === 403 && charges() === 2, `does not count (${r.statusCode})`);

  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id IN (${owner}, ${clientUser}, ${otherUser})`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
