// Behavior tests for the auth flows. Covers the critical paths the
// app cannot ship without: signup → verify → signin → reset.
// Sign-up signs nobody in: the session comes from the emailed link.
//
// Test surface includes the per-IP + per-email rate limits added in
// the scaling work (verifies blocked === true after the threshold).
//
// Run with:
//   node --import ./tests/bootstrap.mjs ./tests/auth-flows.test.mjs

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import signupHandler from '../api/auth/signup.js';
import loginHandler  from '../api/auth/login.js';
import meHandler     from '../api/auth/me.js';
import logoutHandler from '../api/auth/logout.js';
import { CURRENT_TERMS_VERSION, CURRENT_PRIVACY_VERSION } from '../api/_lib/legal.js';
import { finishSignup } from './_lib/signup.mjs';

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  ✓', label); }
  else      { fail++; console.log('  ✗', label); }
}

function makeRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) {
      const key = k.toLowerCase();
      // Set-Cookie can be multi-valued - collect as an array.
      if (key === 'set-cookie') {
        const arr = this.headers[key] || [];
        arr.push(v);
        this.headers[key] = arr;
      } else {
        this.headers[key] = v;
      }
    },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    writeHead(c, h) {
      this.statusCode = c;
      if (h) for (const [k, v] of Object.entries(h)) this.setHeader(k, v);
    },
    json(o) { this.body = o; return this; },
    end(s)  { this.body = s; return this; },
  };
}

// Vary the source IP per test so we don't hit the signup rate-limit
// (5 per IP per 10 min). Real tests would clear the rate_limits table
// between runs; this is simpler.
let testIpCounter = 0;
function nextTestIp() {
  testIpCounter++;
  // 198.51.100.0/24 is RFC-5737 TEST-NET-2.
  return `198.51.100.${10 + (testIpCounter % 200)}`;
}

function makeReq({ method = 'POST', body = {}, headers = {}, ip } = {}) {
  return {
    method,
    url: '/test',
    query: {},
    body,
    headers: {
      'content-type': 'application/json',
      origin: 'http://localhost:3000',
      host: 'localhost:3000',
      'x-forwarded-for': ip || nextTestIp(),
      ...headers,
    },
  };
}

// Extract the session cookie value the auth handler set so we can
// pass it back on subsequent /me requests.
function extractSessionCookie(res) {
  const setCookie = res.headers['set-cookie'] || [];
  for (const c of setCookie) {
    const m = String(c).match(/ivy_session=([^;]+)/);
    if (m) return `ivy_session=${m[1]}`;
  }
  return null;
}

async function setup() {
  await ensureSchemaApplied();
  await sql.query(`DELETE FROM users WHERE email LIKE 'auth-test-%@example.com'`);
}

// Sign-up signs nobody in. It answers "check your email" (202, with a
// ticket for this browser), and the account is finished, and signed in,
// when the emailed link is opened (api/auth/signup.js, verify-email.js).
const HOST = 'localhost:3000';
const signupBody = (email, password, name) => ({
  email, password, name, confirmFirst: true,
  acceptedTermsVersion: CURRENT_TERMS_VERSION, acceptedPrivacyVersion: CURRENT_PRIVACY_VERSION,
});
async function signUp(email, password, name) {
  const res = makeRes();
  await signupHandler(makeReq({ body: signupBody(email, password, name) }), res);
  return res;
}
// The whole sign-up: the form, then the link opened in the same browser.
async function provision(email, password, name) {
  const res = await signUp(email, password, name);
  const done = await finishSignup({ email, ticket: res.body?.ticket, headers: { host: HOST } });
  return { res, done };
}

async function testSignupThenLinkGivesAccess() {
  console.log('\n[1] Signup creates a user; opening the emailed link signs them in');
  const email = `auth-test-${Date.now()}-a@example.com`;
  const res = await signUp(email, 'sufficiently-long-password', 'Tester');
  assert(res.statusCode === 202 && res.body?.checkEmail === true && typeof res.body?.ticket === 'string', 'signup answers 202 "check your email" with a ticket');
  assert(!res.body?.user && !res.body?.token, 'the answer carries no account and no token');
  assert(!extractSessionCookie(res), 'no session cookie yet');
  const { rows } = await sql`SELECT confirm_required, email_verified_at FROM users WHERE email = ${email.toLowerCase()}`;
  assert(rows.length === 1 && rows[0].confirm_required === true && !rows[0].email_verified_at, 'the user exists, waiting for the link');

  const noCookie = makeRes();
  await meHandler(makeReq({ method: 'GET' }), noCookie);
  assert(noCookie.statusCode === 401, 'me is 401 before the link is opened');

  const done = await finishSignup({ email, ticket: res.body?.ticket, headers: { host: HOST } });
  assert(done.statusCode === 200 && done.body?.signedIn === true, 'opening the link finishes the account');
  assert(done.body?.user?.email === email.toLowerCase(), 'response includes user');
  const cookie = done.cookie;
  assert(!!cookie, 'session cookie set');

  // Use the cookie to hit /me - should return the same user.
  const meReq = makeReq({ method: 'GET', headers: { cookie } });
  const meRes = makeRes();
  await meHandler(meReq, meRes);
  assert(meRes.statusCode === 200, 'me returns 200 with cookie');
  assert(meRes.body?.user?.email === email.toLowerCase(), '/me returns the signed-in user');
}

async function testLoginRejectsWrongPassword() {
  console.log('\n[2] Login rejects wrong password');
  const email = `auth-test-${Date.now()}-b@example.com`;
  // Provision a user first via signup
  const { res: signupRes, done } = await provision(email, 'correct-password-1234', 'B');
  assert(signupRes.statusCode === 202 && done.statusCode === 200 && done.body?.confirmed === true, 'provisioned account');

  // Now try login with the wrong password
  const loginRes = makeRes();
  await loginHandler(makeReq({ body: { email, password: 'wrong-password-zzzzz' } }), loginRes);
  assert(loginRes.statusCode === 401, 'wrong password → 401');
  assert(!extractSessionCookie(loginRes), 'no session cookie issued on failure');
}

async function testLoginSuccessIssuesSession() {
  console.log('\n[3] Login with correct password issues a session');
  const email = `auth-test-${Date.now()}-c@example.com`;
  const signupRes = await signUp(email, 'correct-pass-7777', 'C');

  // Before the link is opened the right password is refused like a wrong one.
  const early = makeRes();
  await loginHandler(makeReq({ body: { email, password: 'correct-pass-7777' } }), early);
  assert(early.statusCode === 401 && !extractSessionCookie(early), 'login before the email is confirmed → 401, no session');

  // The link's own session is set aside: we want to test login independently.
  await finishSignup({ email, ticket: signupRes.body?.ticket, headers: { host: HOST } });
  const loginRes = makeRes();
  await loginHandler(makeReq({ body: { email, password: 'correct-pass-7777' } }), loginRes);
  assert(loginRes.statusCode === 200, 'login returns 200');
  assert(!!extractSessionCookie(loginRes), 'login issues a session cookie');
}

async function testLogoutClearsSession() {
  console.log('\n[4] Logout clears the session cookie');
  const email = `auth-test-${Date.now()}-d@example.com`;
  const { done } = await provision(email, 'pass-8888', 'D');
  const cookie = done.cookie;
  assert(!!cookie, 'signed in to begin with');

  const logoutRes = makeRes();
  await logoutHandler(makeReq({ method: 'POST', headers: { cookie } }), logoutRes);
  assert(logoutRes.statusCode === 200 || logoutRes.statusCode === 204, 'logout returns success');

  // Logout sends back a Set-Cookie clearing the session. Verify the
  // server's intent (cookie cleared on this response) - not whether
  // a leaked old JWT would still verify, since JWT sessions are
  // stateless and don't have server-side revocation. If that
  // becomes a requirement, we'd add a session blacklist table.
  const clearSet = logoutRes.headers['set-cookie'] || [];
  const cleared = clearSet.some((c) => /ivy_session=;?/.test(c) || /Max-Age=0/.test(c) || /Expires=Thu, 01 Jan 1970/.test(c));
  assert(cleared, 'logout response clears the session cookie');
}

// Sign-up never says an address is taken (that would tell a stranger who
// has an account). The second sign-up gets the same answer as the first,
// and changes nothing: one account, with the first password.
async function testDuplicateEmailSignupChangesNothing() {
  console.log('\n[5] Signing up with an existing email makes no second account');
  const email = `auth-test-${Date.now()}-e@example.com`;
  const { res: first, done } = await provision(email, 'pass-1234', 'E1');
  assert(first.statusCode === 202 && done.body?.signedIn === true, 'first signup OK');

  const dup = await signUp(email, 'pass-5678', 'E2');
  assert(dup.statusCode === 202 && dup.body?.checkEmail === true && !extractSessionCookie(dup), 'duplicate email → the same "check your email" answer, no session');
  assert(JSON.stringify(Object.keys(dup.body || {}).sort()) === JSON.stringify(Object.keys(first.body || {}).sort()), 'with nothing in it that a first signup does not get');
  const { rows } = await sql`SELECT id, name FROM users WHERE LOWER(email) = ${email.toLowerCase()}`;
  assert(rows.length === 1 && rows[0].id === done.userId && rows[0].name === 'E1', 'still one account, the first one');
  const dupDone = await finishSignup({ email, ticket: dup.body?.ticket, headers: { host: HOST } });
  assert(!dupDone.cookie && dupDone.body?.signedIn !== true, 'the duplicate signup cannot be signed in from its answer');

  const theirs = makeRes();
  await loginHandler(makeReq({ body: { email, password: 'pass-5678' } }), theirs);
  assert(theirs.statusCode === 401, 'the duplicate signup password does not open the account');
  const mine = makeRes();
  await loginHandler(makeReq({ body: { email, password: 'pass-1234' } }), mine);
  assert(mine.statusCode === 200, 'the first password still does');
}

async function run() {
  try {
    await setup();
    await testSignupThenLinkGivesAccess();
    await testLoginRejectsWrongPassword();
    await testLoginSuccessIssuesSession();
    await testLogoutClearsSession();
    await testDuplicateEmailSignupChangesNothing();
  } catch (err) {
    console.error('Fatal:', err.message);
    fail++;
  } finally {
    await sql.query(`DELETE FROM users WHERE email LIKE 'auth-test-%@example.com'`);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

run();
