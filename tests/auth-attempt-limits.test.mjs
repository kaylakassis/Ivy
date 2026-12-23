// Five attempts per 15 minutes on the routes where a secret can be guessed.
//
// The second sign-in step, the three routes that change 2-step settings
// (they check the password or a code) and confirming an authenticator all
// allowed five tries a MINUTE per account: 7,200 guesses a day for someone
// holding a stolen session or a stolen password. Setting a new password
// from a reset link allowed ten tries in a burst. All are now five per 15
// minutes.
//
//   [1] each account route: five attempts are looked at, the sixth is
//       refused with 429 and "about 15 minutes"; two minutes later it is
//       still refused (it used to be allowed again after one); after 15
//       minutes it works; another account is untouched
//   [2] the reset-password route: five per 15 minutes per network address,
//       and still no more than ten an hour
//   [3] the routes that were already at or under five per 15 minutes stay so
//
// Run: node --import ./tests/bootstrap.mjs ./tests/auth-attempt-limits.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);
import { readFileSync } from 'node:fs';
import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { hashPassword, signSession, signMfaToken } from '../api/_lib/auth.js';
import { encrypt } from '../api/_lib/secrets.js';
import { generateSecret, base32Encode } from '../api/_lib/totp.js';
import challenge from '../api/auth/totp/challenge.js';
import totpVerify from '../api/auth/totp/verify.js';
import totpDisable from '../api/auth/totp/disable.js';
import mfaDisable from '../api/auth/mfa/disable.js';
import emailEnable from '../api/auth/mfa/email-enable.js';
import resetPassword from '../api/auth/reset-password.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');

function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { const key = k.toLowerCase(); if (key === 'set-cookie') (this.headers[key] ||= []).push(...(Array.isArray(v) ? v : [v])); else this.headers[key] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; }, json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
let ipN = 0;
async function call(handler, { cookie, body = {}, ip } = {}) {
  ipN += 1;
  const res = mockRes();
  await handler({ method: 'POST', url: '/test', query: {}, body,
    headers: { 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
      'x-real-ip': ip || `198.51.${100 + (ipN % 100)}.${10 + (ipN % 200)}`, ...(cookie ? { cookie } : {}) } }, res);
  return res;
}

const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const created = [];
async function mkUser(tag) {
  const uid = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at, terms_version, terms_accepted_at)
    VALUES (${`authlim-${tag}-${S}@example.com`}, ${await hashPassword('CorrectHorse9')}, 'Auth Limit', NOW(), '2026-05-05', NOW()) RETURNING id`).rows[0].id;
  created.push(uid);
  await sql`UPDATE users SET totp_secret_encrypted = ${encrypt(base32Encode(generateSecret()))}, totp_enrolled_at = NOW() WHERE id = ${uid}`;
  return { uid, session: `ivy_session=${signSession(uid)}`, mfa: `ivy_mfa=${signMfaToken(uid)}` };
}
const age = (key, interval) => sql.query(`UPDATE rate_limits SET attempted_at = attempted_at - $2::interval WHERE key = $1`, [key, interval]);

// name, handler, the key it counts under, how to ask (always with a wrong secret)
const ROUTES = [
  ['the second sign-in step', challenge, (u) => `totp:challenge:${u.uid}`, (u) => ({ cookie: u.mfa, body: { code: '000000' } })],
  ['confirming an authenticator', totpVerify, (u) => `totp:verify:${u.uid}`, (u) => ({ cookie: u.session, body: { code: '000000' } })],
  ['turning the authenticator off', totpDisable, (u) => `totp:disable:${u.uid}`, (u) => ({ cookie: u.session, body: { password: 'not-the-password' } })],
  ['turning 2-step off', mfaDisable, (u) => `mfa:disable:${u.uid}`, (u) => ({ cookie: u.session, body: { password: 'not-the-password' } })],
  ['turning emailed codes on', emailEnable, (u) => `mfa:email:enable:${u.uid}`, (u) => ({ cookie: u.session, body: { code: '000000' } })],
];

async function run() {
  await ensureSchemaApplied();
  const origErr = console.error; const origWarn = console.warn;
  console.error = () => {}; console.warn = () => {};
  try {
    console.log('\n[1] five attempts per 15 minutes per account');
    for (const [name, handler, keyOf, ask] of ROUTES) {
      const u = await mkUser(name.replace(/\W+/g, '-'));   // eslint-disable-line no-await-in-loop
      const first = [];
      for (let i = 0; i < 5; i++) first.push((await call(handler, ask(u))).statusCode);   // eslint-disable-line no-await-in-loop
      assert(first.every((c) => c !== 429 && c !== 200 && c < 500), `${name}: five wrong attempts are each looked at and turned down (${first.join(',')})`);
      let r = await call(handler, ask(u));   // eslint-disable-line no-await-in-loop
      assert(r.statusCode === 429 && /15 minutes/.test(r.body?.error || '') && !/[—–]/.test(r.body?.error || ''), `${name}: the sixth is refused for about 15 minutes (${r.statusCode} "${r.body?.error}")`);
      assert(Number(r.headers['retry-after']) === 900, `${name}: and says so to the app (Retry-After ${r.headers['retry-after']})`);
      await age(keyOf(u), '2 minutes');   // eslint-disable-line no-await-in-loop
      r = await call(handler, ask(u));   // eslint-disable-line no-await-in-loop
      assert(r.statusCode === 429, `${name}: two minutes later it is still refused (${r.statusCode})`);
      await age(keyOf(u), '14 minutes');   // eslint-disable-line no-await-in-loop
      r = await call(handler, ask(u));   // eslint-disable-line no-await-in-loop
      assert(r.statusCode !== 429, `${name}: after 15 minutes an attempt is looked at again (${r.statusCode})`);
      const other = await mkUser(`${name.replace(/\W+/g, '-')}-other`);   // eslint-disable-line no-await-in-loop
      r = await call(handler, ask(other));   // eslint-disable-line no-await-in-loop
      assert(r.statusCode !== 429, `${name}: another account is untouched (${r.statusCode})`);
    }

    console.log('\n[2] setting a new password from a reset link');
    const ip = `203.0.113.${10 + Math.floor(Math.random() * 200)}`;
    await sql`DELETE FROM rate_limits WHERE key IN (${`reset:quarter:ip:${ip}`}, ${`reset:ip:${ip}`})`;
    const tries = [];
    for (let i = 0; i < 5; i++) tries.push((await call(resetPassword, { ip, body: { token: `not-a-real-token-${i}`, password: 'Brand-New-Passw0rd' } })).statusCode);   // eslint-disable-line no-await-in-loop
    assert(tries.every((c) => c === 401), `five tries with a bad link are each turned down as a bad link (${tries.join(',')})`);
    let r = await call(resetPassword, { ip, body: { token: 'not-a-real-token-6', password: 'Brand-New-Passw0rd' } });
    assert(r.statusCode === 429 && /15 minutes/.test(r.body?.error || ''), `the sixth in 15 minutes is refused (${r.statusCode} "${r.body?.error}")`);
    r = await call(resetPassword, { ip: '203.0.113.250', body: { token: 'not-a-real-token-7', password: 'Brand-New-Passw0rd' } });
    assert(r.statusCode === 401, `another network address is untouched (${r.statusCode})`);
    await age(`reset:quarter:ip:${ip}`, '16 minutes');
    await age(`reset:ip:${ip}`, '16 minutes');
    const more = [];
    for (let i = 0; i < 5; i++) more.push((await call(resetPassword, { ip, body: { token: `still-not-real-${i}`, password: 'Brand-New-Passw0rd' } })).statusCode);   // eslint-disable-line no-await-in-loop
    await age(`reset:quarter:ip:${ip}`, '16 minutes');
    r = await call(resetPassword, { ip, body: { token: 'still-not-real-11', password: 'Brand-New-Passw0rd' } });
    assert(more.every((c) => c === 401) && r.statusCode === 429 && /hour/.test(r.body?.error || ''), `and the limit of ten an hour still holds (${more.join(',')} then ${r.statusCode} "${r.body?.error}")`);

    console.log('\n[3] the routes that were already at or under five per 15 minutes');
    const login = src('api/auth/login.js');
    assert(/LOCK_MAX_FAILURES = 5\b/.test(login) && /LOCK_WINDOW_SECONDS = 60 \* 60\b/.test(login), 'sign-in: five wrong passwords lock that email from that network address for an hour');
    const forgot = src('api/auth/forgot-password.js');
    assert(/forgot:ip:\$\{ip\}`,\s+max: 5, windowSeconds: 60 \* 60/.test(forgot) && /forgot:email:\$\{emailKey\}`, max: 3, windowSeconds: 60 \* 60/.test(forgot), 'asking for a reset link: three an hour per email, five an hour per network address');
    const resend = src('api/auth/resend-verification.js');
    assert(/resend-verify:user:\$\{user\.id\}`, max: 3, windowSeconds: 60 \* 60/.test(resend), 'asking for the confirmation email again: three an hour');
    const codes = src('api/_lib/mfaEmail.js');
    assert(/MFA_EMAIL_MAX_PER_HOUR = 5\b/.test(codes), 'asking for an emailed sign-in code: five an hour');
  } finally {
    console.error = origErr; console.warn = origWarn;
    for (const id of created) {
      await sql`DELETE FROM rate_limits WHERE key LIKE ${`%:${id}`}`.catch(() => {});   // eslint-disable-line no-await-in-loop
      await sql`DELETE FROM audit_events WHERE actor_user_id = ${id} OR target_user_id = ${id}`.catch(() => {});   // eslint-disable-line no-await-in-loop
      await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {});   // eslint-disable-line no-await-in-loop
    }
  }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
