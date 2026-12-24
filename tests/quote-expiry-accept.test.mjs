// An expired estimate cannot be accepted.
//
// The "valid until" date was applied only when the estimate page was
// viewed. Accepting looked at the status alone, so an accept sent straight
// to the endpoint (or from a page left open for weeks) turned a long
// expired estimate into an invoice at the old prices.
//
//   [1] accepting an expired estimate is refused: no invoice, marked expired
//   [2] declining one is refused the same way
//   [3] an estimate is good through its last day on the business's own
//       calendar, and one with no date never expires
//   [4] viewing still marks it expired, as before
//
// Run: node --import ./tests/bootstrap.mjs ./tests/quote-expiry-accept.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { todayISOInZone } from '../api/_lib/tz.js';
import quoteViewHandler from '../api/quote-view/[token].js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
globalThis.fetch = async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

function mkRes() {
  return { statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; }, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
let ipN = 1;
async function call(method, token, body = {}) {
  const res = mkRes();
  await quoteViewHandler({ method, url: '/t', query: { token }, body,
    headers: { 'content-type': 'application/json', host: 'www.joinivy.ai', 'x-forwarded-for': `198.18.34.${(ipN++ % 250) + 1}` } }, res);
  return res;
}
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const shift = (iso, days) => new Date(new Date(`${iso}T00:00:00Z`).getTime() + days * 864e5).toISOString().slice(0, 10);

async function run() {
  await ensureSchemaApplied();
  const made = [];
  const mkBiz = async (label, tz) => {
    const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
      VALUES (${`qe-${label}-${S}@example.com`}, 'x', 'Owner', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
    const wid = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end)
      VALUES (${u}, ${`${label} Studio`}, 'active', NOW() + INTERVAL '30 days') RETURNING id`).rows[0].id;
    await sql`INSERT INTO calendar_settings (workspace_id, biz_name, slug, timezone) VALUES (${wid}, ${`${label} Studio`}, ${`qe-${label}-${S}`.toLowerCase()}, ${tz})
      ON CONFLICT (workspace_id) DO UPDATE SET timezone = ${tz}`;
    made.push({ u, wid });
    return wid;
  };
  let n = 0;
  const mkQuote = async (wid, expiry) => {
    const token = crypto.randomBytes(24).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const items = JSON.stringify([{ id: 'i1', description: 'Kitchen repaint', quantity: 1, rate: 800 }]);
    const id = (await sql`INSERT INTO quotes (workspace_id, number, client_name, client_email, items, tax_rate, discount, status, view_token_hash, sent_at, expiry_date)
      VALUES (${wid}, ${`EST-${S}-${++n}`}, 'Quinn Client', ${`qe-client-${S}@example.com`}, ${items}::jsonb, 0, 0, 'sent', ${hash}, NOW(), ${expiry}) RETURNING id`).rows[0].id;
    return { id, token };
  };
  const q = async (id) => (await sql`SELECT status, accepted_at, declined_at, resulting_invoice_id FROM quotes WHERE id = ${id}`).rows[0];
  const invoices = async (wid) => (await sql`SELECT COUNT(*)::int AS n FROM invoices WHERE workspace_id = ${wid}`).rows[0].n;

  const wid = await mkBiz('utc', 'UTC');
  const today = todayISOInZone('UTC');

  console.log('\n[1] accepting an expired estimate');
  const old = await mkQuote(wid, shift(today, -30));
  let r = await call('POST', old.token, { action: 'accept' });
  assert(r.statusCode === 400 && /has expired/.test(r.body?.error || ''), `refused (${r.statusCode} ${r.body?.error})`);
  assert(!/[—–]/.test(r.body?.error || ''), 'no em or en dash in the message');
  let row = await q(old.id);
  assert(row.status === 'expired' && row.accepted_at === null && row.resulting_invoice_id === null, `the estimate is marked expired, not accepted (${row.status})`);
  assert((await invoices(wid)) === 0, 'no invoice was created');
  r = await call('POST', old.token, { action: 'accept' });
  assert(r.statusCode === 400 && (await invoices(wid)) === 0, 'trying again changes nothing');
  const yesterday = await mkQuote(wid, shift(today, -1));
  r = await call('POST', yesterday.token, { action: 'accept' });
  assert(r.statusCode === 400 && (await q(yesterday.id)).status === 'expired' && (await invoices(wid)) === 0, 'one day past is expired too');

  console.log('\n[2] declining an expired estimate');
  const old2 = await mkQuote(wid, shift(today, -5));
  r = await call('POST', old2.token, { action: 'decline', reason: 'too late' });
  row = await q(old2.id);
  assert(r.statusCode === 400 && row.status === 'expired' && row.declined_at === null, `refused; it stays expired, not declined (${r.statusCode} ${row.status})`);

  console.log('\n[3] still valid');
  const lastDay = await mkQuote(wid, today);
  r = await call('POST', lastDay.token, { action: 'accept' });
  row = await q(lastDay.id);
  assert(r.statusCode === 200 && row.status === 'accepted' && !!row.resulting_invoice_id, `on its last day it can be accepted (${r.statusCode} ${r.body?.error || ''})`);
  assert((await invoices(wid)) === 1, 'and the invoice is drafted');
  const future = await mkQuote(wid, shift(today, 10));
  r = await call('POST', future.token, { action: 'accept' });
  assert(r.statusCode === 200 && (await q(future.id)).status === 'accepted', 'a future date is fine');
  const open = await mkQuote(wid, null);
  r = await call('POST', open.token, { action: 'accept' });
  assert(r.statusCode === 200 && (await q(open.id)).status === 'accepted', 'no date means it does not expire');
  const dec = await mkQuote(wid, shift(today, 3));
  r = await call('POST', dec.token, { action: 'decline' });
  assert(r.statusCode === 200 && (await q(dec.id)).status === 'declined', 'a valid estimate can still be declined');
  // The business's own calendar day decides. Whatever the hour, somewhere
  // it is already tomorrow (Kiritimati, UTC+14) or still yesterday (Niue,
  // UTC-11) compared with the other.
  const east = await mkBiz('east', 'Pacific/Kiritimati');
  const west = await mkBiz('west', 'Pacific/Niue');
  const eastToday = todayISOInZone('Pacific/Kiritimati');
  const westToday = todayISOInZone('Pacific/Niue');
  assert(eastToday > westToday, `(the two businesses are on different dates right now: ${eastToday} and ${westToday})`);
  const qWest = await mkQuote(west, westToday);
  r = await call('POST', qWest.token, { action: 'accept' });
  assert(r.statusCode === 200, 'an estimate valid until "today" in the business\'s zone is accepted, though the date has passed further east');
  const qEast = await mkQuote(east, westToday);
  r = await call('POST', qEast.token, { action: 'accept' });
  assert(r.statusCode === 400 && (await q(qEast.id)).status === 'expired', 'the same date is expired for a business where that day is over');

  console.log('\n[4] viewing');
  const viewed = await mkQuote(wid, shift(today, -2));
  r = await call('GET', viewed.token);
  assert(r.statusCode === 200 && r.body.quote.status === 'expired' && (await q(viewed.id)).status === 'expired', 'viewing an expired estimate shows and stores "expired", as before');
  const fresh = await mkQuote(wid, shift(today, 2));
  r = await call('GET', fresh.token);
  assert(r.statusCode === 200 && r.body.quote.status === 'sent', 'viewing a valid one leaves it alone');

  console.log('\n[5] source');
  const src = fs.readFileSync(new URL('../api/quote-view/[token].js', import.meta.url), 'utf8');
  assert(/expiry_date IS NULL OR expiry_date >= \$\{today\}::date/.test(src), 'the accept itself is tied to the date, so nothing can slip between the check and the write');

  for (const m of made) { await sql`DELETE FROM workspaces WHERE id = ${m.wid}`; await sql`DELETE FROM users WHERE id = ${m.u}`; }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
