// A shop page invite sent to an email address is for whoever can read that
// inbox. An account opened on the address without confirming it must not
// see the invite, accept it, decline it, or have it tied to its business.
// Once the address is confirmed everything works as before.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-shop-invite-confirmed.test.mjs
process.env.APP_URL = 'https://www.joinivy.ai';

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession, invalidateUserCache } from '../api/_lib/auth.js';
import shopsIndex from '../api/shops/index.js';
import membersH from '../api/shops/[id]/members.js';
import inviteH from '../api/shops/invite.js';
import { outbound } from './_lib/outbound.mjs';
import { shopInvitesWaiting } from '../api/_lib/shops.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now()}${Math.floor(Math.random() * 1000)}`;

const mkRes = () => {
  const r = { statusCode: 200, body: null, headers: {} };
  r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; };
  r.getHeader = (k) => r.headers[k.toLowerCase()];
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.send = (b) => { r.body = b; return r; };
  r.end = (b) => { if (b !== undefined) r.body = b; return r; };
  return r;
};
let ipN = 0;
async function call(handler, { method = 'GET', query = {}, body, user = null }) {
  const res = mkRes();
  await handler({ method, url: '/test', query, body,
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
      'x-forwarded-for': `203.0.113.${(ipN++ % 200) + 20}`, ...(user ? { cookie: `ivy_session=${signSession(user.id)}` } : {}) } }, res);
  return res;
}

const users = [];
async function mkOwner(tag, biz, { confirmed = true } = {}) {
  const email = `sic-${tag}-${S}@example.com`;
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${email}, 'x', ${tag}, ${confirmed ? new Date().toISOString() : null}, '2026-05-05', NOW()) RETURNING id`).rows[0];
  const w = (await sql`INSERT INTO workspaces (owner_id, name, subscription_status, subscription_period_end, onboarded_at)
    VALUES (${u.id}, ${biz}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0];
  await sql`INSERT INTO calendar_settings (workspace_id, slug, biz_name, timezone) VALUES (${w.id}, ${`sic-${tag}-${S}`}, ${biz}, 'UTC')
    ON CONFLICT (workspace_id) DO UPDATE SET slug = EXCLUDED.slug, biz_name = EXCLUDED.biz_name`;
  users.push(u.id);
  return { id: u.id, email, ws: w.id };
}
const tokenFromMail = (m) => decodeURIComponent((String(m?.html || '').match(/\/shops\/invite\/([A-Za-z0-9_\-%.]+)/) || [])[1] || '');
const memberRow = async (shopId, email) => (await sql`SELECT * FROM shop_members WHERE shop_id = ${shopId} AND LOWER(invite_email) = ${email.toLowerCase()} ORDER BY created_at DESC LIMIT 1`).rows[0];

async function run() {
  await ensureSchemaApplied();
  const A = await mkOwner('owner', 'Shop Owner Co');
  // Someone opened an account on the invitee's address and never confirmed it.
  const X = await mkOwner('invitee', 'Impostor Cuts', { confirmed: false });

  let r = await call(shopsIndex, { method: 'POST', user: A, body: { name: 'Confirmed Street', slug: `sic-${S}` } });
  assert(r.statusCode === 201, `shop created (${r.statusCode})`);
  const shop = r.body.shop;

  console.log('\n[1] an invite to an unconfirmed account\'s address');
  r = await call(membersH, { method: 'POST', user: A, query: { id: shop.id }, body: { email: X.email } });
  assert(r.statusCode === 200 || r.statusCode === 201, `invite sent (${r.statusCode})`);
  let m = await memberRow(shop.id, X.email);
  assert(m && m.workspace_id === null, `is not tied to that account's business (${m?.workspace_id})`);
  const mail = outbound.emails.filter((e) => e.to.map((t) => t.toLowerCase()).includes(X.email)).pop();
  const token = tokenFromMail(mail);
  assert(!!token, 'the invite email carries the link');

  r = await call(shopsIndex, { user: X });
  assert(r.statusCode === 200 && (r.body.invites || []).length === 0, `is not listed for that account (${(r.body.invites || []).length})`);
  assert((await shopInvitesWaiting(X.ws, X.email)).length === 0, 'nor counted among the invites waiting for it');
  r = await call(inviteH, { method: 'POST', user: X, body: { inviteId: m.id, action: 'accept' } });
  assert(r.statusCode === 410, `cannot be accepted by its id (${r.statusCode})`);
  r = await call(inviteH, { method: 'POST', user: X, body: { inviteId: m.id, action: 'decline' } });
  m = await memberRow(shop.id, X.email);
  assert(r.statusCode === 410 && m.status === 'invited', `cannot be declined by its id (${r.statusCode}, ${m.status})`);
  r = await call(inviteH, { method: 'POST', user: X, body: { token, action: 'accept' } });
  m = await memberRow(shop.id, X.email);
  assert(r.statusCode === 403 && r.body?.code === 'email_unconfirmed' && m.status === 'invited', `nor with the link, until the address is confirmed (${r.statusCode} ${r.body?.code}, ${m.status})`);
  assert(/confirm your email/i.test(r.body?.error || '') && !/[\u2013\u2014]/.test(r.body?.error || ''), 'and the reason is said in plain words');

  console.log('\n[2] an invite tied to an unconfirmed account before this was checked');
  await sql`UPDATE shop_members SET workspace_id = ${X.ws} WHERE id = ${m.id}`;
  r = await call(inviteH, { method: 'POST', user: X, body: { inviteId: m.id, action: 'accept' } });
  m = (await sql`SELECT * FROM shop_members WHERE id = ${m.id}`).rows[0];
  assert(r.statusCode === 403 && m.status === 'invited', `is not accepted either (${r.statusCode}, ${m.status})`);
  await sql`UPDATE shop_members SET workspace_id = NULL WHERE id = ${m.id}`;

  console.log('\n[3] once the address is confirmed, it works');
  await sql`UPDATE users SET email_verified_at = NOW() WHERE id = ${X.id}`;
  invalidateUserCache(X.id);
  r = await call(shopsIndex, { user: X });
  assert((r.body.invites || []).length === 1, `the invite is listed (${(r.body.invites || []).length})`);
  assert((await shopInvitesWaiting(X.ws, X.email)).length === 1, 'and counted as waiting');
  r = await call(inviteH, { method: 'POST', user: X, body: { token, action: 'accept' } });
  m = (await sql`SELECT * FROM shop_members WHERE id = ${m.id}`).rows[0];
  assert(r.statusCode === 200 && r.body?.joined === true && m.status === 'active' && m.workspace_id === X.ws, `and can be accepted (${r.statusCode}, ${m.status})`);

  console.log('\n[4] an invite to a confirmed owner is tied to their business as before');
  const C = await mkOwner('confirmed', 'Confirmed Cuts');
  r = await call(membersH, { method: 'POST', user: A, query: { id: shop.id }, body: { email: C.email } });
  m = await memberRow(shop.id, C.email);
  assert(m && m.workspace_id === C.ws, 'tied to the confirmed owner\'s business');
  r = await call(inviteH, { method: 'POST', user: C, body: { inviteId: m.id, action: 'accept' } });
  assert(r.statusCode === 200 && r.body?.joined === true, `accepted from the in-app card (${r.statusCode})`);
}

run()
  .catch((err) => { fail++; console.error('Fatal:', err.message, err.stack); })
  .finally(async () => {
    try { if (users.length) await sql.query('DELETE FROM users WHERE id = ANY($1::uuid[])', [users]); } catch { /* best-effort cleanup */ }
    console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
    process.exit(fail > 0 ? 1 : 0);
  });
