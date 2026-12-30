// A till sale has a ceiling on its number of lines.
//
// POST /api/pos/sale took any number of lines: each became a row in the
// invoice and, for a stocked product, its own stock update, so one request
// could write an invoice of any size and run thousands of updates.
//
//   [1] 101 lines are refused, nothing is written, no stock moves
//   [2] exactly 100 lines still go through
//
// Run: node --import ./tests/bootstrap.mjs ./tests/pos-sale-line-cap.test.mjs
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import saleHandler from '../api/pos/sale.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };

function mkRes() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; },
    setHeader() {}, end() { return this; },
  };
}

async function run() {
  await ensureSchemaApplied();
  const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
  const uid = (await sql`INSERT INTO users (email, password_hash, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`poscap-${S}@example.com`}, 'x', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end)
    VALUES (${uid}, 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
  await sql`INSERT INTO finance_settings (workspace_id, currency) VALUES (${wid}, 'USD') ON CONFLICT (workspace_id) DO NOTHING`;
  const pid = (await sql`INSERT INTO products (workspace_id, name, price, track_stock, stock_qty)
    VALUES (${wid}, 'Serum', 10, TRUE, 500) RETURNING id`).rows[0].id;
  const cookie = `ivy_session=${signSession(uid)}`;
  const stock = async () => (await sql`SELECT stock_qty FROM products WHERE id = ${pid}`).rows[0].stock_qty;
  const invoices = async () => (await sql`SELECT COUNT(*)::int n FROM invoices WHERE workspace_id = ${wid}`).rows[0].n;
  const sale = async (n) => {
    const r = mkRes();
    await saleHandler({ method: 'POST', headers: { cookie }, query: {},
      body: { items: Array.from({ length: n }, () => ({ productId: pid, quantity: 1 })), payment: 'cash', clientName: 'Walk-in' } }, r);
    return r;
  };

  console.log('\n[1] 101 lines');
  let r = await sale(101);
  assert(r.statusCode === 400, `refused (${r.statusCode} ${r.body?.error || ''})`);
  assert(/up to 100 lines/.test(r.body?.error || ''), 'the message says what the limit is');
  assert(!/[—–]/.test(r.body?.error || ''), 'no em or en dash in the message');
  assert((await invoices()) === 0, 'no invoice was created');
  assert((await stock()) === 500, 'no stock moved');

  console.log('\n[2] 100 lines');
  r = await sale(100);
  assert(r.statusCode === 200 && r.body?.paid === true, `goes through (${r.statusCode} ${r.body?.error || ''})`);
  assert((r.body?.invoice?.items || []).length === 100, 'the invoice has all 100 lines');
  assert((await stock()) === 400, 'stock went down by 100');

  await sql`DELETE FROM invoices WHERE workspace_id = ${wid}`;
  await sql`DELETE FROM products WHERE workspace_id = ${wid}`;
  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id = ${uid}`;

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
