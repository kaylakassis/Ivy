// Invoices and estimates are dated by the business's calendar, not UTC's.
//
// The server clock is UTC, and "today" was taken from it (and, where no
// date was written at all, from the database's CURRENT_DATE, also UTC).
// From 4pm in Los Angeles or 7pm in New York that is already tomorrow, so
// an invoice written in the evening was dated the next day, its "due in
// 14 days" moved with it, and it landed in the wrong day (sometimes the
// wrong month, quarter or tax year) in reports. East of UTC the same
// thing happens the other way round in the morning.
//
// At any moment there is a time zone whose date differs from UTC's, so
// the test puts the business in one and needs no fake clock.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/invoice-business-date.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { createDraftInvoice } from '../api/_lib/finance.js';
import invoicesHandler from '../api/invoices/index.js';
import quotesHandler from '../api/quotes/index.js';
import runNowHandler from '../api/recurring-invoices/run-now.js';
import collectHandler from '../api/calendar/bookings/collect.js';
import quoteViewHandler from '../api/quote-view/[token].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '{}' });

const iso = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
const plus = (dateISO, n) => { const d = new Date(`${dateISO}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dateIn = (tz, at = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const ITEMS = [{ id: 'a', description: 'Cut', quantity: 1, rate: 80 }];

async function run() {
  await ensureSchemaApplied();
  const origErr = console.error; console.error = () => {};

  // A zone whose calendar date is not UTC's right now: 14 hours ahead from
  // 10:00 UTC on, 12 hours behind before that.
  const utcToday = new Date().toISOString().slice(0, 10);
  const TZ = new Date().getUTCHours() >= 10 ? 'Pacific/Kiritimati' : 'Etc/GMT+12';
  const bizToday = dateIn(TZ);
  assert(bizToday !== utcToday, `(the business is in ${TZ}, where today is ${bizToday}; UTC says ${utcToday})`);

  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`bizdate-${S}@example.com`}, 'x', 'Biz Date', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  const wid = (await sql`INSERT INTO workspaces (owner_id, name) VALUES (${uid}, 'Evening Studio') RETURNING id`).rows[0].id;
  await sql`INSERT INTO finance_settings (workspace_id, currency) VALUES (${wid}, 'USD') ON CONFLICT (workspace_id) DO NOTHING`;
  await sql`INSERT INTO calendar_settings (workspace_id, timezone) VALUES (${wid}, ${TZ})
            ON CONFLICT (workspace_id) DO UPDATE SET timezone = EXCLUDED.timezone`;
  const cid = (await sql`INSERT INTO clients (workspace_id, name, email) VALUES (${wid}, 'Dana', ${`dana-${S}@example.com`}) RETURNING id`).rows[0].id;
  const cookie = `ivy_session=${signSession(uid)}`;
  const call = async (handler, { method = 'POST', body = {}, query = {}, headers = {} } = {}) => {
    const res = mockRes();
    await handler({ method, url: '/api/x', query, body, headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000', cookie, ...headers } }, res);
    return res;
  };
  const invoice = async (id) => (await sql`SELECT issue_date, due_date FROM invoices WHERE id = ${id}`).rows[0];

  console.log('\n[1] a new invoice or estimate with no date given');
  let r = await call(invoicesHandler, { body: { clientId: cid, items: ITEMS } });
  assert(r.statusCode < 300 && iso((await invoice(r.body?.invoice?.id))?.issue_date) === bizToday, `a new invoice is dated the business's today (${iso((await invoice(r.body?.invoice?.id))?.issue_date)})`);
  r = await call(quotesHandler, { body: { clientId: cid, items: ITEMS } });
  const q = (await sql`SELECT issue_date FROM quotes WHERE id = ${r.body?.quote?.id}`).rows[0];
  assert(r.statusCode < 300 && iso(q?.issue_date) === bizToday, `a new estimate too (${iso(q?.issue_date)})`);
  r = await call(invoicesHandler, { body: { clientId: cid, items: ITEMS, issueDate: '2026-03-09' } });
  assert(iso((await invoice(r.body?.invoice?.id))?.issue_date) === '2026-03-09', 'a date the owner chose is kept exactly');
  r = await call(invoicesHandler, { body: { clientId: cid, items: ITEMS, issueDate: 'tomorrow' } });
  assert(r.statusCode === 400, 'a date that is not a date is still refused');

  console.log('\n[2] invoices the app writes for the owner');
  const made = await createDraftInvoice({ workspaceId: wid, clientId: cid, clientName: 'Dana', clientEmail: null, items: ITEMS, dueInDays: 30 });
  let inv = await invoice(made.id);
  assert(iso(inv.issue_date) === bizToday && iso(inv.due_date) === plus(bizToday, 30), `the assistant's draft invoice: dated today there, due 30 days after that (${iso(inv.issue_date)} / ${iso(inv.due_date)})`);
  // (Billing tracked time is a retired feature and answers 410; its date is covered by the scan in [4].)
  const rec = (await sql`INSERT INTO recurring_invoices (workspace_id, name, client_id, client_name, items, cadence, next_run_at, auto_send)
    VALUES (${wid}, 'Monthly retainer', ${cid}, 'Dana', ${JSON.stringify(ITEMS)}::jsonb, 'monthly', ${plus(utcToday, 20)}, FALSE) RETURNING id`).rows[0].id;
  r = await call(runNowHandler, { body: { id: rec } });
  inv = await invoice(r.body?.invoice?.id);
  assert(r.statusCode < 300 && iso(inv?.issue_date) === bizToday && iso(inv?.due_date) === plus(bizToday, 14), `"run now" on a recurring invoice (${iso(inv?.issue_date)} / ${iso(inv?.due_date)})`);
  const bk = (await sql`INSERT INTO bookings (workspace_id, client_id, client_name, date, start_min, end_min, booking_total)
    VALUES (${wid}, ${cid}, 'Dana', ${plus(utcToday, 3)}, 600, 660, 120) RETURNING id`).rows[0].id;
  r = await call(collectHandler, { body: { id: bk } });
  const collected = (await sql`SELECT i.issue_date FROM bookings b JOIN invoices i ON i.id = b.collect_invoice_id WHERE b.id = ${bk}`).rows[0];
  assert(r.statusCode < 300 && iso(collected?.issue_date) === bizToday, `collecting the balance of an appointment (${iso(collected?.issue_date)})`);
  const token = crypto.randomBytes(24).toString('hex');
  const qid = (await sql`INSERT INTO quotes (workspace_id, number, client_id, client_name, items, status, view_token_hash)
    VALUES (${wid}, ${`EST-${S}`}, ${cid}, 'Dana', ${JSON.stringify(ITEMS)}::jsonb, 'sent', ${crypto.createHash('sha256').update(token).digest('hex')}) RETURNING id`).rows[0].id;
  r = await call(quoteViewHandler, { query: { token }, body: { action: 'accept', signature: 'Dana', signerName: 'Dana' }, headers: { cookie: '', 'x-real-ip': '198.18.92.7' } });
  const fromQuote = (await sql`SELECT i.issue_date, i.due_date FROM quotes q JOIN invoices i ON i.id = q.converted_invoice_id WHERE q.id = ${qid}`.catch(() => ({ rows: [] }))).rows[0]
    || (await sql`SELECT issue_date, due_date FROM invoices WHERE workspace_id = ${wid} ORDER BY created_at DESC LIMIT 1`).rows[0];
  assert(r.statusCode < 300 && iso(fromQuote?.issue_date) === bizToday && iso(fromQuote?.due_date) === plus(bizToday, 14), `the invoice made when a customer accepts an estimate (${r.statusCode}: ${iso(fromQuote?.issue_date)} / ${iso(fromQuote?.due_date)})`);

  console.log('\n[3] the helper');
  const { workspaceToday, addDaysISO } = await import('../api/_lib/businessDay.js').catch(() => ({}));
  assert(typeof workspaceToday === 'function' && (await workspaceToday(wid)) === bizToday, 'workspaceToday gives the business\'s date');
  if (typeof workspaceToday === 'function') {
    await sql`UPDATE calendar_settings SET timezone = 'America/Los_Angeles' WHERE workspace_id = ${wid}`;
    const { invalidateCalendarSettings } = await import('../api/_lib/calendar.js');
    await invalidateCalendarSettings(wid);
    assert((await workspaceToday(wid, new Date('2026-12-24T03:30:00Z'))) === '2026-12-23', '7:30pm on the 23rd in Los Angeles is the 23rd (UTC is already the 24th)');
    assert((await workspaceToday(wid, new Date('2027-01-01T07:59:00Z'))) === '2026-12-31', '11:59pm on New Year\'s Eve there is still the old year');
    assert((await workspaceToday(wid, new Date('2027-01-01T08:00:00Z'))) === '2027-01-01', 'and midnight is the new one');
    assert((await workspaceToday(null)) === utcToday || (await workspaceToday(null)) === new Date().toISOString().slice(0, 10), 'with no business to ask it falls back to UTC');
    assert(addDaysISO('2026-12-23', 14) === '2027-01-06' && addDaysISO('2028-02-28', 1) === '2028-02-29' && addDaysISO('2026-03-07', 2) === '2026-03-09' && addDaysISO('2026-11-01', 0) === '2026-11-01',
      'adding days is calendar arithmetic (year end, leap day, the clocks changing)');
  }

  console.log('\n[4] nowhere else writes an invoice or estimate with the server\'s date');
  const files = [];
  (function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.js')) files.push(p); } })('api');
  const missing = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/INSERT INTO (invoices|quotes)\s*\(([^)]*)\)/g)) {
      if (!/\bissue_date\b/.test(m[2])) missing.push(`${f} (${m[1]})`);
    }
  }
  assert(missing.length === 0, `every place that creates an invoice or estimate sets its date itself (${missing.join(', ') || 'all do'})`);
  const utcDated = files.filter((f) => /INSERT INTO (invoices|quotes)\b/.test(fs.readFileSync(f, 'utf8'))
    && /issueDate\s*=\s*(body\.issueDate \|\| )?new Date\(\)\.toISOString\(\)\.slice\(0, 10\)/.test(fs.readFileSync(f, 'utf8')));
  assert(utcDated.length === 0, `and none of them takes it from the UTC clock (${utcDated.join(', ') || 'none'})`);

  console.error = origErr;
  await sql`DELETE FROM workspaces WHERE id = ${wid}`;
  await sql`DELETE FROM users WHERE id = ${uid}`;
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
