// A proposal with package options ("Basic or Premium") cannot be accepted
// with no option chosen.
//
// Accept applied whatever selections were posted and only checked that
// SOMETHING was left. A client could switch every tier off and accept: the
// invoice was drafted for the required lines alone (the call-out fee,
// without the job), and the estimate was marked accepted.
//
//   [1] every tier switched off: refused, nothing accepted, no invoice
//   [2] two groups, one left empty: refused
//   [3] nothing chosen by the business and nothing sent: refused
//   [4] one per group: accepted, the invoice carries the chosen tiers only
//   [5] two ticked in one group: the first wins, as before
//   [6] an estimate with optional add-ons but no groups is unaffected
//
// Run: node --import ./tests/bootstrap.mjs ./tests/quote-tier-required.test.mjs
import crypto from 'node:crypto';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import quoteViewHandler from '../api/quote-view/[token].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
let ipN = 1;
async function accept(token, selections) {
  const res = mkRes();
  await quoteViewHandler({ method: 'POST', url: '/t', query: { token }, body: { action: 'accept', selections },
    headers: { 'content-type': 'application/json', host: 'www.joinivy.ai', 'x-forwarded-for': `198.18.48.${(ipN++ % 250) + 1}` } }, res);
  return res;
}
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;

async function run() {
  await ensureSchemaApplied();
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`qt-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
    VALUES (${u}, 'Tier Studio', 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  let n = 0;
  const mkQuote = async (items) => {
    const token = crypto.randomBytes(24).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const id = (await sql`INSERT INTO quotes (workspace_id, number, client_name, client_email, items, tax_rate, discount, status, view_token_hash, sent_at)
      VALUES (${wid}, ${`EST-${S}-${++n}`}, 'Quinn Client', ${`qt-client-${S}@example.com`}, ${JSON.stringify(items)}::jsonb, 0, 0, 'sent', ${hash}, NOW()) RETURNING id`).rows[0].id;
    return { id, token };
  };
  const q = async (id) => (await sql`SELECT status, resulting_invoice_id FROM quotes WHERE id = ${id}`).rows[0];
  const invoiceItems = async (id) => {
    const invId = (await q(id)).resulting_invoice_id;
    return invId ? (await sql`SELECT items FROM invoices WHERE id = ${invId}`).rows[0].items : null;
  };
  const invoices = async () => (await sql`SELECT COUNT(*)::int AS n FROM invoices WHERE workspace_id = ${wid}`).rows[0].n;

  const callout = { id: 'fee', description: 'Call-out fee', quantity: 1, rate: 50, optional: false, packageGroup: null, selected: true };
  const tier = (id, rate, selected, group = 'Tier') => ({ id, description: `${id} repaint`, quantity: 1, rate, optional: true, packageGroup: group, selected });

  console.log('\n[1] every tier switched off');
  let quote = await mkQuote([callout, tier('basic', 500, true), tier('premium', 900, false)]);
  let r = await accept(quote.token, [{ id: 'basic', selected: false }, { id: 'premium', selected: false }]);
  assert(r.statusCode === 400, `refused (${r.statusCode} ${r.body?.error || JSON.stringify(r.body)})`);
  assert(/one option in each group/.test(r.body?.error || ''), 'the message says to choose one in each group');
  assert(!/[—–]/.test(r.body?.error || ''), 'no em or en dash in the message');
  assert((await q(quote.id)).status === 'sent', 'the estimate is still open');
  assert((await invoices()) === 0, 'no invoice for the call-out fee alone');

  console.log('\n[2] two groups, one left empty');
  quote = await mkQuote([callout, tier('basic', 500, false), tier('premium', 900, false), tier('matte', 0, false, 'Finish'), tier('gloss', 80, false, 'Finish')]);
  r = await accept(quote.token, [{ id: 'premium', selected: true }]);
  assert(r.statusCode === 400 && (await q(quote.id)).status === 'sent', `refused, still open (${r.statusCode})`);
  assert((await invoices()) === 0, 'no invoice');

  console.log('\n[3] nothing chosen by the business, nothing sent');
  r = await accept(quote.token, undefined);
  assert(r.statusCode === 400 && (await invoices()) === 0, `refused (${r.statusCode})`);

  console.log('\n[4] one per group');
  r = await accept(quote.token, [{ id: 'premium', selected: true }, { id: 'gloss', selected: true }]);
  assert(r.statusCode === 200 && r.body?.accepted === true, `accepted (${r.statusCode} ${r.body?.error || ''})`);
  let items = await invoiceItems(quote.id);
  assert(JSON.stringify((items || []).map((i) => i.id)) === JSON.stringify(['fee', 'premium', 'gloss']), `invoice has the fee and the two chosen options (${(items || []).map((i) => i.id)})`);

  console.log('\n[5] two ticked in one group');
  quote = await mkQuote([callout, tier('basic', 500, false), tier('premium', 900, false)]);
  r = await accept(quote.token, [{ id: 'basic', selected: true }, { id: 'premium', selected: true }]);
  items = await invoiceItems(quote.id);
  assert(r.statusCode === 200 && JSON.stringify((items || []).map((i) => i.id)) === JSON.stringify(['fee', 'basic']), 'accepted with the first one only');

  console.log('\n[6] optional add-ons, no groups');
  quote = await mkQuote([callout, { id: 'extra', description: 'Second coat', quantity: 1, rate: 120, optional: true, packageGroup: null, selected: true }]);
  r = await accept(quote.token, [{ id: 'extra', selected: false }]);
  items = await invoiceItems(quote.id);
  assert(r.statusCode === 200 && JSON.stringify((items || []).map((i) => i.id)) === JSON.stringify(['fee']), 'accepted without the add-on, as before');

  await sql`DELETE FROM invoices WHERE workspace_id = ${wid}`;
  await sql`DELETE FROM quotes WHERE workspace_id = ${wid}`;
  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id = ${u}`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
