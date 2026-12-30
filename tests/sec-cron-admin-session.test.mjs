// An operator's browser session only runs a job as a POST from our own
// pages (security list item 39). A link, an image or another site's form
// cannot run one with their cookie. The scheduler's secret is unchanged.
//   [1] the session: GET no, same-site POST yes, another site's POST no
//   [2] the secrets work for any method, as the scheduler needs
//   [3] a real cron handler follows the same rule
//   [4] the admin screen triggers jobs with POST
//
// Run: node --import ./tests/bootstrap.mjs ./tests/sec-cron-admin-session.test.mjs
process.env.CRON_SECRET = 'cron-test-secret-at-least-32-chars-long-ok';
process.env.ADMIN_SECRET = 'test-admin-secret-at-least-32-chars-long-please';
const S = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
const OPERATOR = `sec-cron-op-${S}@example.com`;
process.env.SUPER_ADMIN_EMAIL = OPERATOR;

import fs from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { signSession } from '../api/_lib/auth.js';
import { cronAuthorized } from '../api/_lib/cronAuth.js';
import docReminders from '../api/cron/doc-reminders.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const HOST = 'www.joinivy.ai';
const req = (method, headers = {}) => ({ method, url: '/api/cron/doc-reminders', query: {}, headers: { host: HOST, ...headers } });
const mkRes = () => ({ statusCode: 200, headers: {}, body: null, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
  status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; return this; }, end(s) { if (s !== undefined) this.body = s; return this; } });
const ids = [];

async function main() {
  await ensureSchemaApplied();
  const op = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${OPERATOR}, 'x', 'Op', NOW()) RETURNING id`).rows[0];
  const plain = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${`sec-cron-plain-${S}@example.com`}, 'x', 'P', NOW()) RETURNING id`).rows[0];
  ids.push(op.id, plain.id);
  const token = signSession(op.id);
  const cookie = { cookie: `ivy_session=${token}` };
  const ours = { origin: `https://${HOST}` };

  console.log('\n[1] the operator\'s session');
  assert(await cronAuthorized(req('GET', cookie)) === false, 'a GET with the cookie (a clicked link, an image) is refused');
  assert(await cronAuthorized(req('GET', { ...cookie, ...ours, referer: `https://${HOST}/account` })) === false, 'a GET is refused even from our own page');
  assert(await cronAuthorized(req('HEAD', cookie)) === false && await cronAuthorized(req('DELETE', { ...cookie, ...ours })) === false, 'so is any other method');
  assert(await cronAuthorized(req('POST', { ...cookie, ...ours })) === true, 'a POST from our own page runs');
  assert(await cronAuthorized(req('POST', { ...cookie, referer: `https://${HOST}/account?tab=admin` })) === true, 'a POST whose Referer is our own page runs');
  assert(await cronAuthorized(req('POST', { ...cookie, origin: 'https://evil.example' })) === false, 'a POST from another site is refused');
  assert(await cronAuthorized(req('POST', { ...cookie, origin: 'https://evil.example', referer: 'https://evil.example/x' })) === false, 'with its Referer too');
  assert(await cronAuthorized(req('POST', { ...cookie, origin: 'null' })) === false, 'a POST from a sandboxed frame (Origin: null) is refused');
  assert(await cronAuthorized(req('POST', { authorization: `Bearer ${token}`, 'x-client-platform': 'ios', origin: 'capacitor://localhost' })) === true, 'the iPhone app\'s "run now" (POST with its own sign-in) runs');
  assert(await cronAuthorized(req('POST', { cookie: `ivy_session=${signSession(plain.id)}`, ...ours })) === false, 'an ordinary account\'s POST is still refused');
  assert(await cronAuthorized(req('POST', ours)) === false, 'a POST with no session is still refused');

  console.log('\n[2] the secrets, any method');
  const bearer = { authorization: `Bearer ${process.env.CRON_SECRET}` };
  assert(await cronAuthorized(req('GET', bearer)) === true && await cronAuthorized(req('POST', bearer)) === true, 'the scheduler\'s bearer secret: GET and POST');
  const admin = { 'x-admin-secret': process.env.ADMIN_SECRET };
  assert(await cronAuthorized(req('GET', admin)) === true && await cronAuthorized(req('POST', admin)) === true, 'the admin secret: GET and POST');
  assert(await cronAuthorized(req('GET', { ...bearer, origin: 'https://evil.example' })) === true, 'the secret does not depend on where the request says it came from');

  console.log('\n[3] a cron handler');
  const run = async (method, headers) => { const r = req(method, headers); const res = mkRes(); res.req = r; await docReminders(r, res); return res.statusCode; };
  assert(await run('GET', cookie) === 401, 'GET with the operator\'s cookie: 401');
  assert(await run('POST', { ...cookie, origin: 'https://evil.example' }) === 401, 'POST from another site: 401');
  assert(await run('POST', { ...cookie, ...ours }) === 200, 'POST from our own page: 200');
  assert(await run('GET', bearer) === 200, 'the scheduler\'s GET: 200');

  console.log('\n[4] the admin screen');
  const page = fs.readFileSync('src/features/account/AccountPage.jsx', 'utf8');
  const triggers = [...page.matchAll(/api\.(\w+)\('\/cron\/[^']+'/g)].map((m) => m[1]);
  assert(triggers.length >= 2 && triggers.every((m) => m === 'post'), `its "run now" buttons use POST (${triggers.join(', ')})`);
  const src = fs.readdirSync('src', { recursive: true }).filter((f) => /\.jsx?$/.test(String(f))).map((f) => `src/${f}`);
  const gets = src.filter((f) => /api\.get\(\s*['"`]\/cron\//.test(fs.readFileSync(f, 'utf8')));
  assert(gets.length === 0, `nothing in the app triggers a job with GET (${gets.join(', ') || 'none'})`);
}

main().catch((e) => { console.error('crashed:', e); fail++; }).finally(async () => {
  for (const id of ids) await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});
  await sql`DELETE FROM cron_runs WHERE name = 'doc-reminders'`.catch(() => {});
  console.log(`\n${fail ? 'FAIL' : 'PASS'}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
});
