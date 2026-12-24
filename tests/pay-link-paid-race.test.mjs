// Making an in-person pay link cannot un-pay an invoice.
//
// POST /api/invoices/pay-link read the invoice, checked it was not paid,
// then wrote back the status, sent date and whole activity list it had
// read. If the invoice was paid in between (the customer finishing on a
// link they already had, or the card webhook landing), that write flipped
// it from "paid" back to "sent", dropped the "paid" line from its
// activity, and replaced the link on the customer's receipt. The owner
// then sees an unpaid invoice for money already collected and may take
// payment twice.
//
// The test makes that timing happen every time: it slips a "mark paid"
// in just before the endpoint's own write.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/pay-link-paid-race.test.mjs
import pg from 'pg';
import crypto from 'node:crypto';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import handler from '../api/invoices/pay-link.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });

// Run `fn` once, immediately before the endpoint's UPDATE of the invoice.
let beforeWrite = null;
const realQuery = pg.Client.prototype.query;
pg.Client.prototype.query = async function patched(text, params) {
  if (beforeWrite && typeof text === 'string' && /UPDATE invoices SET\s+view_token_hash/.test(text)) {
    const fn = beforeWrite; beforeWrite = null;
    await fn((t, p) => realQuery.call(this, t, p));
  }
  return realQuery.call(this, text, params);
};

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
let uid, wid, cookie, n = 0;
async function mkInvoice(status, extra = {}) {
  n += 1;
  const tokenHash = extra.token ? crypto.createHash('sha256').update(extra.token).digest('hex') : null;
  return (await sql`INSERT INTO invoices (workspace_id, number, client_name, items, status, sent_at, view_token_hash, activity)
    VALUES (${wid}, ${`PL-${S}-${n}`}, 'Dana', '[{"id":"1","description":"Cut","quantity":1,"rate":50}]'::jsonb, ${status},
            ${status === 'draft' ? null : new Date(Date.now() - 86400000)}, ${tokenHash},
            ${JSON.stringify(extra.activity || [{ ts: '2026-01-01T00:00:00.000Z', kind: 'created', text: 'Created' }])}::jsonb) RETURNING id`).rows[0].id;
}
const row = async (id) => (await sql`SELECT * FROM invoices WHERE id = ${id}`).rows[0];
async function payLink(id) {
  const res = mockRes();
  await handler({ method: 'POST', url: '/api/invoices/pay-link', query: {}, body: { id },
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie } }, res);
  return res;
}
const markPaid = (id) => async (q) => {
  await q(`UPDATE invoices SET status = 'paid', paid_at = NOW(), paid_method = 'card',
             activity = activity || '[{"ts":"2026-12-23T10:00:00.000Z","kind":"paid","text":"Paid by card"}]'::jsonb WHERE id = $1`, [id]);
};

async function run() {
  await ensureSchemaApplied();
  uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`paylink-${S}@example.com`}, 'x', 'Pay Link', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  wid = (await sql`INSERT INTO workspaces (owner_id, name) VALUES (${uid}, 'Pay Link Co') RETURNING id`).rows[0].id;
  await sql`INSERT INTO finance_settings (workspace_id, currency) VALUES (${wid}, 'USD') ON CONFLICT (workspace_id) DO NOTHING`;
  cookie = `ivy_session=${signSession(uid)}`;

  console.log('\n[1] the invoice is paid while the link is being made');
  const receiptToken = `receipt-${S}`;
  const a = await mkInvoice('sent', { token: receiptToken });
  beforeWrite = markPaid(a);
  let r = await payLink(a);
  let inv = await row(a);
  assert(beforeWrite === null, '(the payment landed between the endpoint\'s read and its write)');
  assert(inv.status === 'paid', `the invoice is still paid (${inv.status})`);
  assert(inv.paid_at != null && inv.paid_method === 'card', 'with its payment date and method');
  assert((inv.activity || []).some((x) => x.kind === 'paid'), 'the "paid" line is still in its activity');
  assert(!(inv.activity || []).some((x) => x.kind === 'pay-link'), 'and no "pay link generated" line was added to a paid invoice');
  assert(inv.view_token_hash === crypto.createHash('sha256').update(receiptToken).digest('hex'), 'the link on the customer\'s receipt still works');
  assert(r.statusCode === 400 && /already paid/i.test(r.body?.error || '') && !r.body?.url, `the owner is told it is already paid, and gets no link (${r.statusCode} "${r.body?.error}")`);

  const b = await mkInvoice('draft');
  beforeWrite = markPaid(b);
  r = await payLink(b);
  inv = await row(b);
  assert(inv.status === 'paid' && r.statusCode === 400, `same for a draft that was paid in that moment (${inv.status}, ${r.statusCode})`);

  const c = await mkInvoice('sent');
  beforeWrite = async (q) => { await q(`UPDATE invoices SET status = 'voided' WHERE id = $1`, [c]); };
  r = await payLink(c);
  inv = await row(c);
  assert(inv.status === 'voided' && r.statusCode === 400 && /voided/i.test(r.body?.error || ''), `voided in that moment: stays voided, and the owner is told (${inv.status}, "${r.body?.error}")`);

  const d = await mkInvoice('sent');
  beforeWrite = async (q) => { await q(`UPDATE invoices SET activity = activity || '[{"ts":"2026-12-23T10:00:01.000Z","kind":"viewed","text":"Viewed by customer"}]'::jsonb WHERE id = $1`, [d]); };
  r = await payLink(d);
  inv = await row(d);
  assert(r.statusCode === 200 && inv.activity.some((x) => x.kind === 'viewed') && inv.activity.some((x) => x.kind === 'pay-link') && inv.activity.some((x) => x.kind === 'created'),
    'an activity line written in that moment is kept alongside the new one');

  console.log('\n[2] making a link works the way it did');
  const e = await mkInvoice('draft');
  r = await payLink(e);
  inv = await row(e);
  const tok = decodeURIComponent(String(r.body?.url || '').split('/invoice/')[1] || '');
  assert(r.statusCode === 200 && tok.length > 20, 'a draft gets a link');
  assert(inv.status === 'sent' && inv.sent_at != null, 'and becomes "sent", with a sent date, so the pay page accepts it');
  assert(inv.view_token_hash === crypto.createHash('sha256').update(tok).digest('hex'), 'the link returned is the one stored');
  assert(r.body?.invoice?.status === 'sent' && typeof r.body?.paymentEnabled === 'boolean', 'the response carries the updated invoice');
  assert(inv.activity.length === 2 && inv.activity[1].kind === 'pay-link', 'one activity line is added');
  const sentAt = new Date(Date.now() - 5 * 86400000);
  const f = await mkInvoice('overdue');
  await sql`UPDATE invoices SET sent_at = ${sentAt} WHERE id = ${f}`;
  r = await payLink(f);
  inv = await row(f);
  assert(r.statusCode === 200 && inv.status === 'overdue' && Math.abs(new Date(inv.sent_at) - sentAt) < 1000, 'an overdue invoice keeps its status and its original sent date');
  const first = inv.view_token_hash;
  r = await payLink(f);
  inv = await row(f);
  assert(r.statusCode === 200 && inv.view_token_hash !== first && inv.activity.filter((x) => x.kind === 'pay-link').length === 2, 'a second link replaces the first (last one wins), as documented');
  const g = await mkInvoice('paid');
  r = await payLink(g);
  assert(r.statusCode === 400 && /already paid/i.test(r.body?.error || ''), 'an invoice that is already paid is refused');
  const h = await mkInvoice('voided');
  r = await payLink(h);
  assert(r.statusCode === 400 && /voided/i.test(r.body?.error || ''), 'a voided invoice is refused');
  r = await payLink(crypto.randomUUID());
  assert(r.statusCode === 400 && /not found/i.test(r.body?.error || ''), 'an invoice that is not this business\'s is not found');
  // A legacy row whose activity is not a list does not break it.
  const i = await mkInvoice('sent');
  await sql`UPDATE invoices SET activity = 'null'::jsonb WHERE id = ${i}`.catch(() => {});
  r = await payLink(i);
  inv = await row(i);
  assert(r.statusCode === 200 && Array.isArray(inv.activity) && inv.activity.at(-1)?.kind === 'pay-link', 'an invoice with no activity list gets one');

  pg.Client.prototype.query = realQuery;
  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id = ${uid}`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
