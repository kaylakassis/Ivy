// Ending sessions for real (security list items 51, 52 and the sign-out half of 38).
//   [1] a password reset ends every earlier session, the one signed a moment before included (51)
//   [2] the session the reset hands back works at once (51)
//   [3] an admin setting a password does the same (51)
//   [4] "Sign out everywhere" ends every session on the server (38)
//   [5] a helper invite cannot be accepted with a session that was ended (52)
//   [6] the button is in Account, Security on every kind of account
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-sessions.test.mjs
process.env.ADMIN_SECRET = 'test-admin-secret-at-least-32-chars-long-please';
process.env.APP_URL = 'https://www.joinivy.ai';

import fs from 'node:fs';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession, hashPassword } from '../api/_lib/auth.js';
import { createToken, KIND_RESET } from '../api/_lib/tokens.js';
import meHandler from '../api/auth/me.js';
import loginHandler from '../api/auth/login.js';
import logoutHandler from '../api/auth/logout.js';
import resetHandler from '../api/auth/reset-password.js';
import adminUser from '../api/admin/users/[id].js';
import helperAccept from '../api/helper/accept.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const HOST = 'www.joinivy.ai';
const PW = 'a-good-password-123';
const mkRes = () => ({ statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
  status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } });
let ipN = 1;
async function call(handler, { method = 'POST', token, body, headers = {}, query = {} } = {}) {
  const req = { method, url: '/api/x', query, headers: { host: HOST, origin: `https://${HOST}`, 'x-real-ip': `198.51.100.${(ipN++ % 250) + 1}`, 'content-type': 'application/json', ...(token ? { cookie: `ivy_session=${token}` } : {}), ...headers } };
  if (body !== undefined) req.body = body;
  const res = mkRes(); res.req = req;
  await handler(req, res);
  return res;
}
const sessionOf = (res) => { const c = [].concat(res.headers['set-cookie'] || []).find((x) => /^ivy_session=[^;]+/.test(x) && !/Max-Age=0/.test(x)); return c ? c.split(';')[0].slice('ivy_session='.length) : null; };
const alive = async (token, headers) => (await call(meHandler, { method: 'GET', token, headers })).statusCode === 200;
const ids = [];
async function mk(tag, extra = {}) {
  const email = `sec-sess-${tag}-${S}@example.com`;
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, signup_role)
    VALUES (${email}, ${await hashPassword(PW)}, 'Sess Person', NOW(), 'x', ${extra.role || 'owner'}) RETURNING id`).rows[0];
  ids.push(u.id);
  return { id: u.id, email };
}
// Early in a second, so "signed a moment ago" and "reset now" are in the same one.
const earlyInSecond = async () => { while (Date.now() % 1000 > 250) await new Promise((r) => setTimeout(r, 20)); };

async function main() {
  await ensureSchemaApplied();
  await sql`DELETE FROM rate_limits WHERE key LIKE 'login%' OR key LIKE 'reset:%' OR key LIKE 'helper-accept:%'`;

  console.log('\n[1] password reset ends earlier sessions');
  const a = await mk('reset');
  const old = signSession(a.id, { iat: Math.floor(Date.now() / 1000) - 3600 });
  let resetToken = await createToken({ userId: a.id, kind: KIND_RESET, ttlMinutes: 30 });
  await earlyInSecond();
  const justNow = signSession(a.id);                      // a copied session, signed this very second
  assert(await alive(old) && await alive(justNow), 'before the reset both sessions work');
  await earlyInSecond();
  const justNow2 = signSession(a.id);
  let r = await call(resetHandler, { body: { token: resetToken, password: 'brand-new-password-789' } });
  assert(r.statusCode === 200, `the reset goes through (${r.statusCode})`);
  assert(await alive(old) === false, 'a session from an hour ago is dead');
  assert(await alive(justNow2) === false, 'a session signed in the second before the reset is dead too');
  const stamp = (await sql`SELECT password_changed_at, NOW() AS now FROM users WHERE id = ${a.id}`).rows[0];
  const gapMs = new Date(stamp.now).getTime() - new Date(stamp.password_changed_at).getTime();
  const iatOfDead = jwt.decode(justNow2).iat * 1000;
  assert(new Date(stamp.password_changed_at).getTime() > iatOfDead, `the stamp is not set back behind it (stamp is ${new Date(stamp.password_changed_at).getTime() - iatOfDead} ms after that session's second began, ${gapMs} ms ago)`);

  console.log('\n[2] the session the reset hands back');
  const fresh = sessionOf(r);
  assert(!!fresh && await alive(fresh), 'works on the very next request');
  resetToken = await createToken({ userId: a.id, kind: KIND_RESET, ttlMinutes: 30 });
  r = await call(resetHandler, { body: { token: resetToken, password: 'another-new-password-321' }, headers: { 'x-client-platform': 'ios' } });
  assert(r.statusCode === 200 && typeof r.body.token === 'string' && await alive(null, { authorization: `Bearer ${r.body.token}`, 'x-client-platform': 'ios' }), 'the iPhone app gets a token that works at once');
  assert(await alive(fresh) === false, 'and the first reset\'s session is ended by the second reset');
  r = await call(loginHandler, { body: { email: a.email, password: 'another-new-password-321' } });
  assert(r.statusCode === 200 && await alive(sessionOf(r)), 'signing in with the new password gives a working session');

  console.log('\n[3] an admin sets a password');
  const b = await mk('adminset');
  await earlyInSecond();
  const bTok = signSession(b.id);
  r = await call(adminUser, { method: 'PATCH', query: { id: b.id }, body: { password: 'set-by-the-operator-55' }, headers: { 'x-admin-secret': process.env.ADMIN_SECRET } });
  assert(r.statusCode === 200 && await alive(bTok) === false, `a session signed in the second before is dead (${r.statusCode})`);

  console.log('\n[4] sign out everywhere');
  const c = await mk('everywhere');
  const laptop = signSession(c.id, { iat: Math.floor(Date.now() / 1000) - 7200 });
  const copied = signSession(c.id, { iat: Math.floor(Date.now() / 1000) - 600 });
  const phone = signSession(c.id);
  r = await call(logoutHandler, { token: laptop });
  assert(r.statusCode === 204 && await alive(copied) && await alive(phone), 'a plain sign-out leaves the other devices signed in');
  assert(await alive(laptop), 'and does not end a copy of that session (what "everywhere" is for)');
  r = await call(logoutHandler, { token: phone, body: { everywhere: true }, headers: { origin: 'https://evil.example' } });
  assert(r.statusCode === 403 && await alive(phone), 'another site cannot trigger it');
  r = await call(logoutHandler, { token: signSession(c.id, { imp: ids[0] }), body: { everywhere: true } });
  assert(r.statusCode === 403 && await alive(phone), 'an admin viewing as the owner cannot either');
  r = await call(logoutHandler, { token: phone, body: { everywhere: true } });
  assert(r.statusCode === 204, `"Sign out everywhere" answers like a sign-out (${r.statusCode})`);
  const [l2, c2, p2] = [await alive(laptop), await alive(copied), await alive(phone)];
  assert(!l2 && !c2 && !p2, `every session is dead: the laptop, the copied one and this one (${[l2, c2, p2].map((x) => (x ? 'alive' : 'dead')).join(', ')})`);
  assert([].concat(r.headers['set-cookie'] || []).some((x) => /^ivy_session=;/.test(x)), 'this browser\'s cookie is cleared');
  const audit = (await sql`SELECT 1 FROM audit_events WHERE target_user_id = ${c.id} AND action = 'auth.logout_everywhere'`).rows.length;
  assert(audit === 1, 'it is written to the audit trail');
  r = await call(loginHandler, { body: { email: c.email, password: PW } });
  assert(r.statusCode === 200 && await alive(sessionOf(r)), 'signing in again works straight away');
  r = await call(logoutHandler, { body: { everywhere: true } });
  assert(r.statusCode === 204, 'with no session it is a plain sign-out, and nothing breaks');
  r = await call(logoutHandler, { token: phone, body: { everywhere: true } });
  const stillIn = await alive(sessionOf(await call(loginHandler, { body: { email: c.email, password: PW } })));
  assert(r.statusCode === 204 && stillIn, 'a session that is already ended cannot end the new ones');

  console.log('\n[5] helper invite and an ended session');
  const owner = await mk('boss');
  const helper = await mk('helper', { role: 'client' });
  const ws = (await sql`INSERT INTO workspaces (owner_id, subscription_status, subscription_period_end, onboarded_at) VALUES (${owner.id}, 'active', NOW() + INTERVAL '30 days', NOW()) RETURNING id`).rows[0];
  const staff = (await sql`INSERT INTO staff_members (workspace_id, name, email, active, owner_managed) VALUES (${ws.id}, 'Hana Helper', ${helper.email}, TRUE, TRUE) RETURNING id`).rows[0];
  const invite = async () => {
    const raw = crypto.randomBytes(24).toString('base64url');
    await sql`INSERT INTO helper_invites (workspace_id, staff_member_id, email, token_hash, expires_at)
      VALUES (${ws.id}, ${staff.id}, ${helper.email}, ${crypto.createHash('sha256').update(raw).digest('hex')}, NOW() + INTERVAL '2 days')`;
    return raw;
  };
  const staffUser = async () => (await sql`SELECT user_id FROM staff_members WHERE id = ${staff.id}`).rows[0].user_id;
  const stolen = signSession(helper.id, { iat: Math.floor(Date.now() / 1000) - 900 });
  // The helper notices and signs out everywhere; the copied session is ended.
  await call(logoutHandler, { token: signSession(helper.id), body: { everywhere: true } });
  let raw = await invite();
  r = await call(helperAccept, { token: stolen, body: { token: raw } });
  assert(r.statusCode === 401 && r.body?.error === 'sign-in-required' && await staffUser() === null, `the ended session cannot accept the invite (${r.statusCode} ${r.body?.error || ''})`);
  const login = await call(loginHandler, { body: { email: helper.email, password: PW } });
  r = await call(helperAccept, { token: sessionOf(login), body: { token: raw } });
  assert(r.statusCode === 200 && await staffUser() === helper.id, `signed in properly, the same link is accepted (${r.statusCode})`);
  await sql`UPDATE staff_members SET user_id = NULL, accepted_at = NULL WHERE id = ${staff.id}`;
  raw = await invite();
  r = await call(helperAccept, { token: signSession(owner.id, { iat: Math.floor(Date.now() / 1000) + 5 }), body: { token: raw } });
  assert(r.statusCode === 403 && r.body?.error === 'wrong-account', 'someone else\'s live session is still told "wrong account"');
  await sql`UPDATE users SET deleted_at = NOW(), email = ${`gone-${S}@example.com`} WHERE id = ${helper.id}`;
  const fresh2 = `sec-sess-newhelper-${S}@example.com`;
  await sql`UPDATE staff_members SET email = ${fresh2} WHERE id = ${staff.id}`;
  await sql`UPDATE helper_invites SET email = ${fresh2} WHERE staff_member_id = ${staff.id} AND used_at IS NULL`;
  const { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } = await import('../api/_lib/legal.js');
  r = await call(helperAccept, { token: sessionOf(login), body: { token: raw, name: 'New Helper', password: PW, acceptedTermsVersion: CURRENT_TERMS_VERSION, acceptedPrivacyVersion: CURRENT_PRIVACY_VERSION, acceptedAccountEmails: true } });
  assert(r.statusCode === 200 && r.body?.created === true, `a deleted account's leftover session does not get in the way of a new helper signing up (${r.statusCode} ${r.body?.error || ''})`);
  const made = (await sql`SELECT id FROM users WHERE email = ${fresh2}`).rows[0];
  if (made) ids.push(made.id);

  console.log('\n[6] the button');
  const btn = fs.existsSync('src/features/account/SignOutEverywhere.jsx') ? fs.readFileSync('src/features/account/SignOutEverywhere.jsx', 'utf8') : '';
  const auth = fs.readFileSync('src/lib/auth.jsx', 'utf8');
  assert(/signOut\(\{ everywhere: true \}\)/.test(btn) && /api\.post\('\/auth\/logout', \{ everywhere: true \}\)/.test(auth), 'asks the server to end every session');
  const pages = ['src/features/account/AccountPage.jsx', 'src/features/client/ClientProfile.jsx', 'src/features/helper/HelperAccount.jsx'];
  const without = pages.filter((p) => !/<SignOutEverywhere\/>/.test(fs.readFileSync(p, 'utf8')));
  assert(without.length === 0, `is on the owner, client and helper account pages (${without.join(', ') || 'all three'})`);
  const words = btn.slice(btn.indexOf('return ('));
  assert(/Sign out everywhere/.test(words) && /every phone and browser, including this one/.test(words) && !/[\u2013\u2014]/.test(words), 'says what it does in plain words, no dashes');
  assert(/catch \(e\)[\s\S]{0,200}setErr\(/.test(btn), 'and says so if it could not be done, instead of pretending');
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const id of ids) { await sql`DELETE FROM workspaces WHERE owner_id = ${id}`.catch(() => {}); await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {}); }
  await sql`DELETE FROM rate_limits WHERE key LIKE 'login%' OR key LIKE 'reset:%' OR key LIKE 'helper-accept:%'`.catch(() => {});
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
