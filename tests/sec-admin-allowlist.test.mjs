// Who is an operator is decided by the allowlist on every request
// (security list items 40 and 26).
//   [1] someone taken off SUPER_ADMIN_EMAIL is no longer an admin anywhere,
//       even though their account still says user_type = 'super_admin'
//   [2] the label is cleared the next time the account is seen
//   [3] an operator on the list keeps working, and is cut off the moment the list changes
//   [4] an operator's address that was never confirmed gets nothing: no admin,
//       no Admin tab, and no pass to download the admin screen's code (item 26)
//   [5] bug reports are emailed to the list only
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-admin-allowlist.test.mjs
process.env.ADMIN_SECRET = 'test-admin-secret-at-least-32-chars-long-please';
process.env.CRON_SECRET = 'cron-test-secret-at-least-32-chars-long-ok';
process.env.APP_URL = 'https://www.joinivy.ai';
const S = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const CURRENT = `sec-op-current-${S}@example.com`;
const FORMER = `sec-op-former-${S}@example.com`;
const UNCONFIRMED = `sec-op-unconfirmed-${S}@example.com`;
process.env.SUPER_ADMIN_EMAIL = `${CURRENT}, ${UNCONFIRMED}`;

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession, hashPassword } from '../api/_lib/auth.js';
import * as admin from '../api/_lib/admin.js';
import { cronAuthorized } from '../api/_lib/cronAuth.js';
import { outbound } from './_lib/outbound.mjs';
import meHandler from '../api/auth/me.js';
import loginHandler from '../api/auth/login.js';
import operatorPass from '../api/auth/operator-pass.js';
import cronHealth from '../api/admin/cron-health.js';
import bugReports from '../api/bug-reports.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const HOST = 'www.joinivy.ai';
const mkRes = () => ({ statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
  status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } });
let ipN = 1;
async function call(handler, { method = 'GET', token, body, headers = {} } = {}) {
  const req = { method, url: '/api/x', query: {}, headers: { host: HOST, origin: `https://${HOST}`, 'x-real-ip': `198.51.100.${(ipN++ % 250) + 1}`, 'content-type': 'application/json', ...(token ? { cookie: `ivy_session=${token}` } : {}), ...headers } };
  if (body !== undefined) req.body = body;
  const res = mkRes(); res.req = req;
  await handler(req, res);
  return res;
}
const sessReq = (token, method = 'GET') => ({ method, url: '/api/x', query: {}, headers: { host: HOST, origin: `https://${HOST}`, cookie: `ivy_session=${token}` } });
const PW = 'a-good-password-123';
const ids = [];
async function mk(email, { verified = true, type = 'regular' } = {}) {
  const u = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, user_type, terms_version, signup_role)
    VALUES (${email}, ${await hashPassword(PW)}, 'Op Person', ${verified ? new Date() : null}, ${type}, 'x', 'owner') RETURNING id`).rows[0];
  ids.push(u.id);
  return { id: u.id, token: signSession(u.id) };
}
const typeOf = async (id) => (await sql`SELECT user_type FROM users WHERE id = ${id}`).rows[0]?.user_type;
const hasPass = (res) => [].concat(res.headers['set-cookie'] || []).some((c) => /^ivy_op=[^;]+/.test(c) && !/Max-Age=0/.test(c));
const waitFor = async (fn, ms = 2000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 40)); } return false; };

async function main() {
  await ensureSchemaApplied();
  await sql`DELETE FROM rate_limits WHERE key LIKE 'login%' OR key LIKE 'bug:%'`;
  const warn = console.warn; console.warn = () => {};

  console.log('\n[1] taken off the list, still labelled super_admin');
  const former = await mk(FORMER, { type: 'super_admin' });
  let res = mkRes();
  assert(await admin.requireSuperAdmin(sessReq(former.token), res) === false && res.statusCode === 403, `the admin check refuses (${res.statusCode})`);
  res = await call(cronHealth, { token: former.token });
  assert(res.statusCode === 403, `an admin endpoint answers 403 (${res.statusCode})`);
  assert(await admin.isSuperAdminBySession(sessReq(former.token)) === false, 'the session-only check (cron "run now", limit bypass) says no');
  assert(await cronAuthorized(sessReq(former.token, 'POST')) === false, 'cannot run a job');
  res = await call(operatorPass, { token: former.token });
  assert(res.statusCode === 404 && !hasPass(res), `gets no pass for the admin screen's code (${res.statusCode})`);

  console.log('\n[2] the label is cleared');
  const cleared = await waitFor(async () => (await typeOf(former.id)) === 'regular');
  assert(cleared, `user_type is back to regular after the refused request (${await typeOf(former.id)})`);
  const former2 = await mk(`sec-op-former2-${S}@example.com`, { type: 'super_admin' });
  res = await call(meHandler, { token: former2.token });
  assert(res.statusCode === 200 && res.body.user.isSuperAdmin === false, 'the app is told this is not an operator (no Admin tab)');
  assert(await typeOf(former2.id) === 'regular' && res.body.user.user_type === 'regular', 'and simply opening the app clears the label');
  res = await call(loginHandler, { method: 'POST', body: { email: FORMER, password: PW } });
  assert(res.statusCode === 200 && res.body.user.isSuperAdmin === false, 'signing in says the same');

  console.log('\n[3] on the list');
  const current = await mk(CURRENT);
  res = mkRes();
  assert(await admin.requireSuperAdmin(sessReq(current.token), res) === true, 'the admin check allows');
  res = await call(cronHealth, { token: current.token });
  assert(res.statusCode === 200, `an admin endpoint answers (${res.statusCode})`);
  res = await call(meHandler, { token: current.token });
  assert(res.body.user.isSuperAdmin === true && await typeOf(current.id) === 'super_admin', 'the app shows the Admin tab and the label is set');
  res = await call(operatorPass, { token: current.token });
  assert(res.statusCode === 204 && hasPass(res), 'gets the pass for the admin screen');
  assert(await cronAuthorized(sessReq(current.token, 'POST')) === true, 'can run a job from the admin screen');
  res = mkRes();
  assert(await admin.requireSuperAdmin({ method: 'GET', headers: { host: HOST, 'x-admin-secret': process.env.ADMIN_SECRET } }, res) === true, 'the admin secret (scripts) is unchanged');
  // The list changes: the very next request is refused, with no new sign-in.
  process.env.SUPER_ADMIN_EMAIL = UNCONFIRMED;
  res = mkRes();
  assert(await admin.requireSuperAdmin(sessReq(current.token), res) === false && res.statusCode === 403, 'removed from the list: the same session is refused on its next request');
  assert(await admin.isSuperAdminBySession(sessReq(current.token)) === false && await cronAuthorized(sessReq(current.token, 'POST')) === false, 'for jobs too');
  res = await call(operatorPass, { token: current.token });
  assert(res.statusCode === 404 && !hasPass(res), 'and for the admin screen\'s code');
  assert(await waitFor(async () => (await typeOf(current.id)) === 'regular'), 'the label goes with it');
  process.env.SUPER_ADMIN_EMAIL = `${CURRENT}, ${UNCONFIRMED}`;
  res = await call(meHandler, { token: current.token });
  assert(res.body.user.isSuperAdmin === true && await typeOf(current.id) === 'super_admin', 'put back on the list: an operator again');

  console.log('\n[4] an operator\'s address that was never confirmed');
  const un = await mk(UNCONFIRMED, { verified: false });
  res = await call(operatorPass, { token: un.token });
  assert(res.statusCode === 404 && !hasPass(res), `no pass for the admin screen's code (${res.statusCode})`);
  res = mkRes();
  assert(await admin.requireSuperAdmin(sessReq(un.token), res) === false, 'not an admin');
  res = await call(meHandler, { token: un.token });
  assert(res.body.user.isSuperAdmin === false && await typeOf(un.id) === 'regular', 'no Admin tab, never labelled');
  res = await call(loginHandler, { method: 'POST', body: { email: UNCONFIRMED, password: PW } });
  assert(res.statusCode === 200 && res.body.user.isSuperAdmin === false, 'signing in says the same');
  await sql`UPDATE users SET email_verified_at = NOW() WHERE id = ${un.id}`;
  res = await call(operatorPass, { token: un.token });
  assert(res.statusCode === 204 && hasPass(res), 'once the address is confirmed, the pass is given');

  // No allowlist configured at all: nobody can have been taken off it, so
  // an operator named by the label alone (set in the database) must not
  // lose the admin screen on the day this ships.
  console.log('\n[4b] no allowlist configured');
  const labelled = await mk(`sec-op-labelled-${S}@example.com`, { type: 'super_admin' });
  const listed = process.env.SUPER_ADMIN_EMAIL;
  process.env.SUPER_ADMIN_EMAIL = '';
  res = mkRes();
  assert(await admin.requireSuperAdmin(sessReq(labelled.token), res) === true, 'the label still makes an admin');
  res = await call(meHandler, { token: labelled.token });
  assert(res.body.user.isSuperAdmin === true && await typeOf(labelled.id) === 'super_admin', 'the Admin tab shows and the label is left alone');
  res = await call(operatorPass, { token: labelled.token });
  assert(res.statusCode === 204 && hasPass(res), 'and the pass for the admin screen is given');
  const plain = await mk(`sec-op-plain-${S}@example.com`);
  res = mkRes();
  assert(await admin.requireSuperAdmin(sessReq(plain.token), res) === false, 'an ordinary account is still not an admin');
  process.env.SUPER_ADMIN_EMAIL = listed;
  res = mkRes();
  assert(await admin.requireSuperAdmin(sessReq(labelled.token), res) === false, 'once a list exists, the label alone opens nothing');

  console.log('\n[5] bug reports');
  const former3 = await mk(`sec-op-former3-${S}@example.com`, { type: 'super_admin' });
  const reporter = await mk(`sec-op-reporter-${S}@example.com`);
  const before = outbound.emails.length;
  res = await call(bugReports, { method: 'POST', token: reporter.token, body: { title: `Allowlist test ${S}`, body: 'details', url: 'https://www.joinivy.ai/app' } });
  await waitFor(async () => outbound.emails.slice(before).some((m) => (m.subject || '').includes(`Allowlist test ${S}`)));
  const mail = outbound.emails.slice(before).find((m) => (m.subject || '').includes(`Allowlist test ${S}`));
  const to = [].concat(mail?.to || []);
  assert(res.statusCode === 201 && to.includes(CURRENT), `the report is emailed to the operators on the list (${to.length} recipients)`);
  assert(!to.some((a) => /sec-op-former/.test(a)), 'and not to an account that only carries the old label');
  void former3;
  await sql`DELETE FROM bug_reports WHERE title = ${`Allowlist test ${S}`}`.catch(() => {});
  console.warn = warn;
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const id of ids) await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  await sql`DELETE FROM rate_limits WHERE key LIKE 'login%' OR key LIKE 'bug:%'`.catch(() => {});
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
