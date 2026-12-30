// A borrowed session cannot lock the owner out or delete the account
// (security list items 37 and 38).
//   [1] the first authenticator-app setup asks for the password (37)
//   [2] deleting the account asks for the password (38)
//   [3] an iPhone app from before this (no password field) still can, right after signing in
//   [4] the screens ask for it
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-password-confirm.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);
process.env.APP_URL = 'https://www.joinivy.ai';

import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession, hashPassword } from '../api/_lib/auth.js';
import enroll from '../api/auth/totp/enroll.js';
import accountDelete from '../api/account/delete.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const S = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const HOST = 'www.joinivy.ai';
const PW = 'a-good-password-123';
const mkRes = () => ({ statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
  status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } });
let ipN = 1;
async function call(handler, { token, body = {}, headers = {} } = {}) {
  const req = { method: 'POST', url: '/api/x', query: {}, body, headers: { host: HOST, origin: `https://${HOST}`, 'x-real-ip': `198.51.100.${(ipN++ % 250) + 1}`, 'content-type': 'application/json', cookie: `ivy_session=${token}`, ...headers } };
  const res = mkRes(); res.req = req;
  await handler(req, res);
  return res;
}
const ids = [];
async function mk(tag, { emailCodes = false } = {}) {
  const email = `sec-pw-${tag}-${S}@example.com`;
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, signup_role, mfa_email_enabled_at)
    VALUES (${email}, ${await hashPassword(PW)}, 'Pw Person', NOW(), 'x', 'owner', ${emailCodes ? new Date() : null}) RETURNING id`).rows[0];
  ids.push(u.id);
  const now = Math.floor(Date.now() / 1000);
  // `borrowed`: a session that has been open for an hour (left on a shared
  // computer, or copied). `fresh`: signed in a moment ago.
  return { id: u.id, email, borrowed: signSession(u.id, { iat: now - 3600 }), fresh: signSession(u.id), elevenMin: signSession(u.id, { iat: now - 11 * 60 }) };
}
const pending = async (id) => !!(await sql`SELECT totp_pending_secret_encrypted AS p FROM users WHERE id = ${id}`).rows[0]?.p;
const deleted = async (id) => !!(await sql`SELECT deleted_at FROM users WHERE id = ${id}`).rows[0]?.deleted_at;

async function main() {
  await ensureSchemaApplied();
  await sql`DELETE FROM rate_limits WHERE key LIKE 'totp:enroll:%' OR key LIKE 'account:delete:%'`;

  console.log('\n[1] first authenticator-app setup');
  const a = await mk('totp');
  let r = await call(enroll, { token: a.borrowed });
  assert(r.statusCode === 400 && r.body?.code === 'password_required' && !r.body?.secret && !(await pending(a.id)), `a borrowed session with no password gets no setup (${r.statusCode} ${r.body?.code || ''})`);
  assert(/sign out, sign in again/.test(r.body?.error || '') && !/[\u2013\u2014]/.test(r.body?.error || ''), 'and is told what to do, in plain words');
  r = await call(enroll, { token: a.borrowed, body: { password: 'not-the-password-1' } });
  assert(r.statusCode === 401 && !(await pending(a.id)), `a wrong password is refused (${r.statusCode})`);
  r = await call(enroll, { token: a.elevenMin });
  assert(r.statusCode === 400 && r.body?.code === 'password_required', 'a sign-in 11 minutes old is not recent enough');
  r = await call(enroll, { token: a.borrowed, body: { password: PW } });
  assert(r.statusCode === 200 && typeof r.body?.secret === 'string' && Array.isArray(r.body?.backupCodes) && await pending(a.id), 'the right password starts the setup, as before');
  const guess = await mk('totp-guess');
  const codes = [];
  for (let i = 0; i < 7; i++) codes.push((await call(enroll, { token: guess.borrowed, body: { password: `guess-number-${i}` } })).statusCode);
  assert(codes.slice(0, 5).every((c) => c === 401) && codes.slice(5).every((c) => c === 429), `guessing the password here is capped at five tries (${codes.join(',')})`);
  for (let i = 0; i < 8; i++) await call(enroll, { token: a.elevenMin });
  r = await call(enroll, { token: a.borrowed, body: { password: PW } });
  assert(r.statusCode === 200, 'tapping "Set up" with no password does not use up those tries');
  const on = await mk('totp-on', { emailCodes: true });
  r = await call(enroll, { token: on.fresh });
  assert(r.statusCode === 400 && r.body?.code === 'password_required', 'with 2-step already on, the password is needed however recent the sign-in (unchanged)');

  console.log('\n[2] deleting the account');
  const d = await mk('delete');
  r = await call(accountDelete, { token: d.borrowed, body: { confirmEmail: d.email } });
  assert(r.statusCode === 403 && r.body?.code === 'password_required' && !(await deleted(d.id)), `a borrowed session that knows the email cannot delete (${r.statusCode} ${r.body?.code || ''})`);
  assert(/sign out, sign in again/.test(r.body?.error || '') && !/[\u2013\u2014]/.test(r.body?.error || ''), 'and is told what to do, in plain words');
  r = await call(accountDelete, { token: d.borrowed, body: { confirmEmail: d.email, password: 'not-the-password-1' } });
  assert(r.statusCode === 403 && r.body?.code === 'wrong_password' && !(await deleted(d.id)), `a wrong password is refused (${r.statusCode})`);
  r = await call(accountDelete, { token: d.fresh, body: { confirmEmail: d.email, password: 'not-the-password-2' } });
  assert(r.statusCode === 403 && !(await deleted(d.id)), 'a wrong password is refused even from a fresh sign-in');
  r = await call(accountDelete, { token: d.borrowed, body: { confirmEmail: 'someone-else@example.com', password: PW } });
  assert(r.statusCode === 400 && !(await deleted(d.id)), 'the email still has to match');
  r = await call(accountDelete, { token: signSession(d.id, { imp: ids[0] }), body: { confirmEmail: d.email, password: PW } });
  assert(r.statusCode === 403 && !(await deleted(d.id)), 'an admin viewing as the owner still cannot');
  r = await call(accountDelete, { token: d.borrowed, body: { confirmEmail: d.email, password: PW } });
  assert(r.statusCode === 200 && r.body?.deleted === true && await deleted(d.id), 'the email and the right password delete the account');
  const dg = await mk('delete-guess');
  const dcodes = [];
  for (let i = 0; i < 7; i++) dcodes.push((await call(accountDelete, { token: dg.borrowed, body: { confirmEmail: dg.email, password: `guess-number-${i}` } })).statusCode);
  assert(dcodes.slice(0, 5).every((c) => c === 403) && dcodes.slice(5).every((c) => c === 429) && !(await deleted(dg.id)), `guessing the password here is capped at five tries (${dcodes.join(',')})`);

  console.log('\n[3] an iPhone app from before this');
  const oldApp = { 'x-client-platform': 'ios', origin: 'capacitor://localhost' };
  const o = await mk('oldapp');
  r = await call(enroll, { token: o.fresh, headers: oldApp, body: {} });
  assert(r.statusCode === 200 && typeof r.body?.secret === 'string', 'right after signing in, the first authenticator setup works with no password');
  r = await call(accountDelete, { token: o.borrowed, headers: oldApp, body: { confirmEmail: o.email } });
  assert(r.statusCode === 403 && /sign out, sign in again, and delete your account within 10 minutes/.test(r.body?.error || '') && !(await deleted(o.id)),
    'deleting from a session that has been open a while: told to sign in again first (the app shows this message)');
  r = await call(accountDelete, { token: signSession(o.id), headers: oldApp, body: { confirmEmail: o.email } });
  assert(r.statusCode === 200 && r.body?.deleted === true && await deleted(o.id), 'after signing in again, deleting works from the old app with no password');

  console.log('\n[4] the screens');
  const forms = ['src/features/account/AccountPage.jsx', 'src/features/client/ClientProfile.jsx', 'src/features/helper/HelperAccount.jsx'];
  const missing = forms.filter((f) => { const t = fs.readFileSync(f, 'utf8'); return !/api\.post\('\/account\/delete', \{ confirmEmail: confirm\.trim\(\), password \}\)/.test(t) || !/type="password"/.test(t); });
  assert(missing.length === 0, `all three "delete my account" forms ask for the password and send it (${missing.join(', ') || 'owner, client, helper'})`);
  const two = fs.readFileSync('src/features/account/TwoFactor.jsx', 'utf8');
  assert(/api\.post\('\/auth\/totp\/enroll', \{ password \}\)/.test(two) && /if \(mode !== 'app-password'\) \{ open\('app-password'\); return; \}/.test(two), 'the authenticator setup asks for the password first, every time');
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const id of ids) { await sql`DELETE FROM workspaces WHERE owner_id = ${id}`.catch(() => {}); await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {}); }
  await sql`DELETE FROM rate_limits WHERE key LIKE 'totp:enroll:%' OR key LIKE 'account:delete:%'`.catch(() => {});
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
