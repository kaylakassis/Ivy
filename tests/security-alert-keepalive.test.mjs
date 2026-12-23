// Security alert emails are not dropped when the response goes out.
//
// "New sign-in from a device we have not seen", "your password was
// changed" and "2-step verification was turned off" are started at the
// end of the request and not waited for, so the person is not kept
// waiting on the mail provider. On the serverless host the function is
// frozen the moment the response is sent, and an email still on its way
// at that moment is lost. Nothing told the host to stay up for it.
//
// This test plays the host: it collects what the code hands to
// waitUntil, lets the handler return, waits for exactly those promises,
// then "freezes" (mail that had not reached the provider by then is
// lost). The mail provider is slow on purpose.
//
// Run: node --import ./tests/bootstrap.mjs ./tests/security-alert-keepalive.test.mjs
process.env.SECRETS_KEY ||= 'a'.repeat(64);

import { ensureSchemaApplied } from '../api/_lib/ensureSchema.js';
import { sql } from '../api/_lib/db.js';
import { hashPassword, signMfaToken } from '../api/_lib/auth.js';
import { encrypt } from '../api/_lib/secrets.js';
import { generateSecret, base32Encode, generateTotp } from '../api/_lib/totp.js';
import { notifyPasswordChanged, notifyTwoFactorChanged, maybeNotifyNewSignIn } from '../api/_lib/securityNotify.js';
import loginHandler from '../api/auth/login.js';
import challengeHandler from '../api/auth/totp/challenge.js';

let pass = 0, fail = 0;
const assert = (c, l) => { if (c) { pass++; console.log('  ✓', l); } else { fail++; console.log('  ✗', l); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The host.
let waited = [];
let frozen = false;
globalThis[Symbol.for('@vercel/request-context')] = { get: () => ({ waitUntil: (p) => { waited.push(p); } }) };
// A slow mail provider: the email only counts if it arrives before the freeze.
const delivered = [];
globalThis.fetch = async (url, init = {}) => {
  if (String(url).includes('resend.com')) {
    await sleep(250);
    if (!frozen) delivered.push(JSON.parse(init.body || '{}'));
    return { ok: true, status: 200, json: async () => ({ id: 'e_1' }), text: async () => '{}' };
  }
  return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
};
const mailTo = (email) => delivered.filter((m) => [].concat(m.to || []).includes(email));

// Run one request the way the host does, then report what was delivered.
async function asHost(fn) {
  waited = []; frozen = false;
  const out = await fn();                 // the response has gone out
  const handed = waited.length;
  await Promise.all(waited);              // the host waits for what it was handed, and nothing else
  frozen = true;
  await sleep(600);                       // anything still in flight is lost
  return { out, handed };
}
function mockRes() {
  return { statusCode: 200, headers: {}, body: undefined, status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    json(o) { this.body = o; return this; }, end(s) { this.body = s ?? this.body; return this; } };
}
const S = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const PW = 'Correct-horse-battery-9!';
const ids = [];
async function mkUser(tag) {
  const email = `alert-${tag}-${S}@example.com`;
  const id = (await sql`INSERT INTO users (email, password_hash, name, email_verified_at) VALUES (${email}, ${await hashPassword(PW)}, 'Alert Person', NOW()) RETURNING id`).rows[0].id;
  ids.push(id);
  return { id, email };
}
let n = 0;
const headers = (ua, extra = {}) => ({ 'content-type': 'application/json', origin: 'http://localhost:3000', host: 'localhost:3000',
  'x-real-ip': `198.18.91.${10 + (n++ % 200)}`, 'user-agent': ua, ...extra });

async function run() {
  await ensureSchemaApplied();
  const origErr = console.error; console.error = () => {};

  console.log('\n[1] signing in from a new device');
  const a = await mkUser('signin');
  const login = (ua) => async () => { const res = mockRes(); await loginHandler({ method: 'POST', url: '/api/auth/login', query: {}, body: { email: a.email, password: PW }, headers: headers(ua) }, res); return res; };
  let r = await asHost(login('Mozilla/5.0 (Macintosh) Laptop/1'));
  assert(r.out.statusCode === 200 && mailTo(a.email).length === 0, 'the first device on record signs in with no alert (as before)');
  const known = (await sql`SELECT known_login_fingerprints AS k FROM users WHERE id = ${a.id}`).rows[0].k;
  assert(Array.isArray(known) && known.length === 1, 'and the device is remembered, even though nobody waited for that write');
  r = await asHost(login('Mozilla/5.0 (Linux) SomebodyElse/9'));
  assert(r.out.statusCode === 200, 'a sign-in from a second device succeeds');
  assert(r.handed >= 1, 'the host is asked to stay up for the alert');
  assert(mailTo(a.email).length === 1, `the "new sign-in" email is delivered (${mailTo(a.email).length})`);
  assert(/sign[- ]?in/i.test(mailTo(a.email)[0]?.subject || ''), `it is the new sign-in alert ("${mailTo(a.email)[0]?.subject}")`);

  console.log('\n[2] signing in from a new device with 2-step on');
  const b = await mkUser('mfa');
  const secret = generateSecret();
  await sql`UPDATE users SET totp_secret_encrypted = ${encrypt(base32Encode(secret))}, totp_enrolled_at = NOW(),
      known_login_fingerprints = '["someolddevice"]'::jsonb WHERE id = ${b.id}`;
  r = await asHost(async () => { const res = mockRes(); await challengeHandler({ method: 'POST', url: '/api/auth/totp/challenge', query: {}, body: { code: generateTotp(secret) },
    headers: headers('Mozilla/5.0 (X11) NewPhone/3', { cookie: `ivy_mfa=${signMfaToken(b.id)}` }) }, res); return res; });
  assert(r.out.statusCode === 200 && !!r.out.body?.user, `the code is accepted (${r.out.statusCode})`);
  assert(mailTo(b.email).length === 1, `the "new sign-in" email is delivered (${mailTo(b.email).length})`);

  console.log('\n[3] password changed, 2-step turned on or off');
  const c = await mkUser('pw');
  r = await asHost(async () => { notifyPasswordChanged({ userId: c.id, ip: '198.18.91.5', userAgent: 'Mozilla/5.0' }); });
  assert(r.handed === 1 && mailTo(c.email).length === 1, `"your password was changed" is delivered (${mailTo(c.email).length})`);
  r = await asHost(async () => { notifyTwoFactorChanged({ userId: c.id, enabled: false, method: 'totp', ip: '198.18.91.5', userAgent: 'Mozilla/5.0' }); });
  assert(r.handed === 1 && mailTo(c.email).length === 2, `"2-step verification was turned off" is delivered (${mailTo(c.email).length})`);
  r = await asHost(async () => { notifyTwoFactorChanged({ userId: c.id, enabled: true, method: 'email', ip: '198.18.91.5', userAgent: 'Mozilla/5.0' }); });
  assert(mailTo(c.email).length === 3, '"2-step verification was turned on" is delivered');

  console.log('\n[4] nothing else about them changed');
  let t0 = Date.now();
  const p = maybeNotifyNewSignIn({ userId: a.id, ip: '198.18.91.6', userAgent: 'Mozilla/5.0 (Third) Device/1' });
  assert(typeof p?.then === 'function' && Date.now() - t0 < 100, 'the caller is handed a promise at once and is not held up by the mail provider');
  frozen = false; await p;
  assert(mailTo(a.email).length === 2, 'and that promise finishes when the email has gone');
  // A failure inside never escapes, to the caller or to the host.
  waited = []; frozen = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('mail provider down'); };
  let threw = false;
  try { await notifyPasswordChanged({ userId: c.id }); await Promise.all(waited); } catch { threw = true; }
  globalThis.fetch = realFetch;
  assert(threw === false, 'a mail provider failure is swallowed (it cannot break sign-in or be reported as a crash)');
  waited = [];
  try { await maybeNotifyNewSignIn({}); await notifyPasswordChanged({ userId: '00000000-0000-0000-0000-000000000000' }); } catch { threw = true; }
  assert(threw === false, 'no user, or a user that does not exist: nothing happens');
  // Outside a request (a script, a test) there is no host to ask.
  delete globalThis[Symbol.for('@vercel/request-context')];
  frozen = false; const before = mailTo(c.email).length;
  await notifyPasswordChanged({ userId: c.id });
  assert(mailTo(c.email).length === before + 1, 'with no host to ask, it simply sends');

  console.error = origErr;
  await sql`DELETE FROM rate_limits WHERE key LIKE 'login:%198.18.91.%'`;
  for (const id of ids) { await sql`DELETE FROM rate_limits WHERE key LIKE ${'%' + id + '%'}`.catch(() => {}); await sql`DELETE FROM users WHERE id = ${id}`.catch(() => {}); }
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}: ${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
}
run().catch((e) => { console.error(e); process.exit(1); });
